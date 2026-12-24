import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createStore } from "zustand";
import { serverInfoFor } from "../../shared/index.ts";
import { createClient } from "../client.ts";
import type { PreviewFile } from "../components/FilePreview.tsx";
import { DeviceScope } from "../device-scope.tsx";
import { LOCAL_DEVICE, type DeviceRead } from "../devices.ts";
import { revokeReadScope } from "../read-scope.ts";
import { DeviceReadsProvider } from "../read-view.ts";
import { withPointerClicks } from "../test-pointer.ts";
import { AreaRoot } from "./area.tsx";
import { TargetImage } from "./image.tsx";
import { TargetLightbox } from "./lightbox.tsx";

const file: PreviewFile = {
  name: "Screen.png", url: "/sample.png", mime: "image/png", size: null,
  target: { kind: "sent", messageId: 7, index: 1 },
};
const src = file.url + "?inline=1";
const button = (name: string) => screen.getByRole("button", { name });
const level = () => screen.getByRole("status", { name: "Zoom level" }).textContent;
const link = (status: DeviceRead["status"], writable = true) => new Map<string, DeviceRead>([[LOCAL_DEVICE, { status, lastOnlineAt: 1, writable }]]);
const pointer = { pointerId: 1, button: 0, clientX: 500, clientY: 400 };

beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1000);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(800);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(DOMRect.fromRect({ width: 1000, height: 800 }));
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function load(dialog: HTMLElement, width = 1680, height = 1312) {
  const img = dialog.querySelector("img")!;
  Object.defineProperties(img, { naturalWidth: { value: width }, naturalHeight: { value: height } });
  fireEvent.load(img);
  return img;
}

function show(over: Partial<PreviewFile> = {}, enabled = true) {
  const close = vi.fn();
  const client = createClient(null);
  const post = vi.spyOn(client, "postFileAction").mockResolvedValue({ target: "original" });
  const reads = createStore(() => link("online"));
  const server = { ...serverInfoFor("darwin"), fileActions: enabled };
  render(
    <DeviceReadsProvider value={reads}>
      <DeviceScope client={client} server={server}>
        <AreaRoot area="workbench"><TargetLightbox file={{ ...file, ...over }} src={src} onClose={close} /></AreaRoot>
      </DeviceScope>
    </DeviceReadsProvider>,
  );
  const dialog = screen.getByRole("dialog", { name: over.name ?? file.name });
  const stage = dialog.querySelector<HTMLElement>("[data-image-stage]")!;
  const capture = vi.fn();
  stage.setPointerCapture = capture;
  const press = (key: string, modifiers = {}) => fireEvent.keyDown(dialog, { key, ...modifiers });
  return { dialog, stage, close, capture, press, post, reads };
}

it("keeps only the name and Close while loading, and retries the failed picture with a fresh element", () => {
  const { dialog } = show();
  expect(dialog).toHaveAttribute("data-area", "workbench");
  expect(dialog).toHaveAttribute("data-width", "image");
  expect(dialog.querySelector(".t-lightbox-name")).toHaveTextContent(file.name);
  expect(button("Close")).toBeInTheDocument();
  const first = dialog.querySelector("img")!;
  expect(first).toHaveAttribute("src", src);
  expect(screen.getByRole("img", { name: "Loading" })).toBeInTheDocument();
  expect(screen.queryByRole("group")).toBeNull();
  fireEvent.error(first);
  expect(screen.getByRole("alert")).toHaveTextContent("Can’t open Screen.png");
  expect(screen.queryByRole("group")).toBeNull();
  fireEvent.click(button("Try again"));
  expect(button("Close")).toHaveFocus();
  expect(screen.getByRole("img", { name: "Loading" })).toBeInTheDocument();
  expect(load(dialog)).not.toBe(first);
  expect(screen.queryByRole("alert")).toBeNull();
  expect(level()).toBe("50%");
});

it("steps from Fit and pans only with plain arrows within the edges", () => {
  const { dialog, press } = show();
  const img = load(dialog);
  expect(press("ArrowRight")).toBe(true);
  expect(press("+", { metaKey: true })).toBe(true);
  expect(level()).toBe("50%");
  press("+");
  expect(level()).toBe("63%");
  press("1");
  expect(level()).toBe("100%");
  expect(press("ArrowRight", { ctrlKey: true })).toBe(true);
  expect(press("ArrowUp", { shiftKey: true })).toBe(true);
  expect(press("ArrowLeft", { altKey: true })).toBe(true);
  expect(press("ArrowRight")).toBe(false);
  for (let i = 0; i < 10; i++) press("ArrowUp");
  expect(img.style.transform).toContain("-48px), calc(-50% + 256px");
  press("-");
  expect(level()).toBe("80%");
  press("0");
  expect(level()).toBe("50%");
  for (const [name, percent] of [["Zoom in", "63%"], ["Zoom out", "50%"], ["Actual size", "100%"], ["Fit", "50%"]] as const) {
    fireEvent.click(button(name));
    expect(level()).toBe(percent);
  }
});

it("leaves Fit at minimum scale only on an axis that moves", () => {
  const { dialog, press, stage } = show();
  const img = load(dialog, 1000, 18000);
  expect(level()).toBe("5%");
  press("ArrowRight");
  fireEvent.pointerDown(img, pointer);
  fireEvent.pointerMove(stage, { ...pointer, clientX: 540 });
  expect(button("Fit")).toHaveAttribute("aria-pressed", "true");
  fireEvent.pointerMove(stage, { ...pointer, clientY: 300 });
  fireEvent.pointerUp(stage, pointer);
  expect(button("Fit")).toHaveAttribute("aria-pressed", "false");
  expect(img.style.transform).toContain("-50px");
  press("0");
  press("ArrowDown");
  expect(img.style.transform).toContain("-48px");
});

it("anchors wheel zoom at the pointer and double clicks still reach a pannable picture", () => {
  const { dialog, stage, capture, close } = show();
  const img = load(dialog);
  const wheel = new WheelEvent("wheel", { bubbles: true, cancelable: true, clientX: 600, clientY: 400, deltaY: -500 });
  fireEvent(stage, wheel);
  expect(wheel.defaultPrevented).toBe(true);
  expect(level()).toBe("136%");
  expect(img.style.transform).toContain("-171.");
  for (const percent of ["100%", "50%"]) {
    for (const detail of [1, 2]) {
      fireEvent.pointerDown(img, pointer);
      fireEvent.pointerUp(img, pointer);
      fireEvent.click(img, { detail });
    }
    fireEvent.doubleClick(img, pointer);
    expect(level()).toBe(percent);
  }
  expect(capture).not.toHaveBeenCalled();
  expect(close).not.toHaveBeenCalled();
});

it("captures only a drag, stays open after dragging back, crossing or canceling, and closes on blank", () => {
  const { dialog, stage, capture, close, press } = show();
  const img = load(dialog);
  press("1");
  for (const origin of [img, stage]) {
    capture.mockClear();
    fireEvent.pointerDown(origin, pointer);
    fireEvent.pointerMove(stage, { ...pointer, clientX: 503 });
    expect(capture).not.toHaveBeenCalled();
    fireEvent.pointerMove(stage, { ...pointer, clientX: 600 });
    expect(capture).toHaveBeenCalledWith(1);
    expect(img.style.transform).toContain("100px");
    fireEvent.pointerMove(stage, pointer);
    fireEvent.pointerUp(stage, pointer);
    fireEvent.click(stage);
  }
  fireEvent.pointerDown(img, pointer);
  fireEvent.pointerUp(stage, pointer);
  fireEvent.click(stage);
  fireEvent.pointerDown(stage, pointer);
  fireEvent.pointerCancel(stage, pointer);
  fireEvent.click(stage);
  fireEvent.click(button("Fit"));
  expect(close).not.toHaveBeenCalled();
  fireEvent.pointerDown(stage, pointer);
  fireEvent.pointerUp(stage, pointer);
  fireEvent.click(stage);
  expect(close).toHaveBeenCalledTimes(1);
});

it("returns focus to the exact thumbnail after Escape and Close", async () => {
  function Pictures() {
    const [open, setOpen] = useState(false);
    return (
      <>
        <TargetImage src="/other.png" alt="Other" onOpen={() => setOpen(true)} />
        <TargetImage src={src} alt={file.name} onOpen={() => setOpen(true)} />
        {open && <TargetLightbox file={file} src={src} onClose={() => setOpen(false)} />}
      </>
    );
  }
  render(<Pictures />);
  const origin = button(file.name);
  const user = userEvent.setup({ pointerEventsCheck: 0 });
  for (const escape of [true, false]) {
    button("Other").focus();
    fireEvent.click(origin);
    await waitFor(() => expect(button("Close")).toHaveFocus());
    if (escape) await user.keyboard("{Escape}");
    else await user.click(button("Close"));
    await waitFor(() => expect(origin).toHaveFocus());
    expect(screen.queryByRole("dialog")).toBeNull();
  }
});

it("uses the download URL, retries only the failed action and drops unavailable actions live", async () => {
  const { dialog, reads, post } = show();
  load(dialog);
  for (const name of ["Show in Finder", "Open with default app"]) expect(button(name)).toHaveAttribute("title", name);
  const download = screen.getByRole("link", { name: "Download" });
  expect(download).toHaveAttribute("title", "Download");
  expect(download).toHaveAttribute("href", file.url);
  expect(download).toHaveAttribute("download", file.name);
  post.mockRejectedValueOnce(new Error("Unavailable")).mockResolvedValueOnce({ target: "copy" });
  fireEvent.click(button("Open with default app"));
  expect(button("Show in Finder")).toBeDisabled();
  expect(await screen.findByRole("alert")).toHaveTextContent("Couldn’t open the file");
  await withPointerClicks(() => userEvent.setup({ pointerEventsCheck: 0 }).click(button("Try again")));
  expect(await screen.findByText(/Showing the copy/)).toBeInTheDocument();
  expect(post.mock.calls).toEqual([[file.target, "open"], [file.target, "open"]]);
  post.mockRejectedValueOnce(new Error("Unavailable"));
  fireEvent.click(button("Show in Finder"));
  expect(await screen.findByRole("alert")).toHaveTextContent("Couldn’t show the file");
  expect(post).toHaveBeenLastCalledWith(file.target, "reveal");
  act(() => reads.setState(link("online", false), true));
  expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  const actions = within(screen.getByRole("group", { name: "File actions" }));
  expect(actions.queryByRole("button")).toBeNull();
  expect(actions.getByRole("link", { name: "Download" })).toBeInTheDocument();
  act(() => reads.setState(link("offline", false), true));
  expect(screen.queryByRole("group", { name: "File actions" })).toBeNull();
  expect(button("Fit")).toBeInTheDocument();
});

it("keeps a loaded picture offline but removes it as soon as its read scope ends", () => {
  const { dialog, close, reads } = show();
  load(dialog);
  act(() => reads.setState(link("offline", false), true));
  expect(dialog).toBeInTheDocument();
  act(() => revokeReadScope({ kind: "device", device: LOCAL_DEVICE }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(close).toHaveBeenCalledTimes(1);
});

it.each([
  { over: { name: "file.exe" }, enabled: true, reveal: true },
  { over: { target: null }, enabled: true, reveal: false },
  { over: {}, enabled: false, reveal: false },
])("omits forbidden file actions for $over with server availability $enabled", ({ over, enabled, reveal }) => {
  const { dialog } = show(over, enabled);
  load(dialog);
  expect(screen.getByRole("link", { name: "Download" })).toBeInTheDocument();
  expect(!!screen.queryByRole("button", { name: "Show in Finder" })).toBe(reveal);
  expect(screen.queryByRole("button", { name: "Open with default app" })).toBeNull();
});
