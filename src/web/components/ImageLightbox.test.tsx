import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { serverInfoFor } from "../../shared/index.ts";
import { ServerInfoProvider } from "../server-info.tsx";
import { AttachmentList } from "./Attachments.tsx";
import type { PreviewFile } from "./FilePreview.tsx";
import { ImageLightbox } from "./ImageLightbox.tsx";

const ID = "0000000000000001";
const file: PreviewFile = { name: "screen.png", mime: "image/png", size: 2048, url: `/api/uploads/${ID}/screen.png`, target: { kind: "upload", id: ID } };

beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1000);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(800);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(DOMRect.fromRect({ x: 0, y: 0, width: 1000, height: 800 }));
  HTMLElement.prototype.setPointerCapture = vi.fn();
});
afterEach(() => vi.restoreAllMocks());

function openLightbox(onOpenChange: (open: boolean) => void = () => {}) {
  render(
    <ServerInfoProvider value={serverInfoFor("darwin")}>
      <ImageLightbox file={file} open onOpenChange={onOpenChange} />
    </ServerInfoProvider>,
  );
  const dialog = screen.getByRole("dialog", { name: "screen.png" });
  const img = within(dialog).getByRole("img", { name: "screen.png" });
  Object.defineProperty(img, "naturalWidth", { value: 2000 });
  Object.defineProperty(img, "naturalHeight", { value: 1000 });
  fireEvent.load(img);
  const level = () => within(dialog).getByRole("status", { name: "Zoom level" }).textContent;
  return { dialog, img, level, stage: dialog.querySelector<HTMLElement>("[data-image-stage]")! };
}

describe("ImageLightbox", () => {
  it("opens fitted to the window and steps with the toolbar, Fit, and 100%", () => {
    const { dialog, img, level } = openLightbox();
    expect(level()).toBe("50%");
    expect(img).toHaveStyle({ width: "1000px", height: "500px" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Zoom in" }));
    expect(level()).toBe("63%");
    fireEvent.click(within(dialog).getByRole("button", { name: "Actual size" }));
    expect(level()).toBe("100%");
    expect(within(dialog).getByRole("button", { name: "Actual size" })).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(within(dialog).getByRole("button", { name: "Zoom out" }));
    expect(level()).toBe("80%");
    fireEvent.click(within(dialog).getByRole("button", { name: "Fit" }));
    expect(level()).toBe("50%");
    expect(within(dialog).getByRole("link", { name: /Download/ })).toHaveAttribute("download", "screen.png");
    expect(within(dialog).getByRole("button", { name: /Show in Finder/ })).toBeInTheDocument();
  });

  it("titles each file action so the icon-only narrow toolbar still names it on hover", () => {
    const { dialog } = openLightbox();
    expect(within(dialog).getByRole("link", { name: /Download/ })).toHaveAttribute("title", "Download");
    expect(within(dialog).getByRole("button", { name: /Show in Finder/ })).toHaveAttribute("title", "Show in Finder");
    expect(within(dialog).getByRole("button", { name: /Open/ })).toHaveAttribute("title", "Open");
  });

  it("zooms with + - 0 1 keys and closes on Escape", () => {
    const onOpenChange = vi.fn();
    const { dialog, level } = openLightbox(onOpenChange);
    fireEvent.keyDown(dialog, { key: "+" });
    expect(level()).toBe("63%");
    fireEvent.keyDown(dialog, { key: "1" });
    expect(level()).toBe("100%");
    fireEvent.keyDown(dialog, { key: "-" });
    expect(level()).toBe("80%");
    fireEvent.keyDown(dialog, { key: "0" });
    expect(level()).toBe("50%");
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("zooms at the pointer on wheel, pans a zoomed image by dragging, and double-click swaps Fit and 100%", () => {
    const { img, level, stage } = openLightbox();
    const wheel = new WheelEvent("wheel", { deltaY: -200, clientX: 500, clientY: 400, bubbles: true, cancelable: true });
    act(() => {
      stage.dispatchEvent(wheel);
    });
    expect(wheel.defaultPrevented).toBe(true);
    expect(parseInt(level()!, 10)).toBeGreaterThan(50);

    fireEvent.doubleClick(stage, { clientX: 500, clientY: 400 });
    expect(level()).toBe("100%");
    expect(stage).toHaveAttribute("data-pannable");
    fireEvent.pointerDown(stage, { pointerId: 1, button: 0, clientX: 500, clientY: 400 });
    fireEvent.pointerMove(stage, { pointerId: 1, clientX: 600, clientY: 450 });
    fireEvent.pointerUp(stage, { pointerId: 1, clientX: 600, clientY: 450 });
    expect(img.style.transform).toBe("translate(calc(-50% + 100px), calc(-50% + 50px))");
    fireEvent.pointerDown(stage, { pointerId: 2, button: 0, clientX: 0, clientY: 0 });
    fireEvent.pointerMove(stage, { pointerId: 2, clientX: 5_000, clientY: 5_000 });
    expect(img.style.transform).toBe("translate(calc(-50% + 500px), calc(-50% + 100px))");

    fireEvent.doubleClick(stage, { clientX: 500, clientY: 400 });
    expect(level()).toBe("50%");
    expect(stage).not.toHaveAttribute("data-pannable");
  });

  it("floats as a framed window smaller than the app window over the dimming scrim, which closes it on press", async () => {
    const onOpenChange = vi.fn();
    const { dialog } = openLightbox(onOpenChange);
    expect(dialog).not.toHaveAttribute("data-fullscreen");
    expect(dialog).toHaveAttribute("data-floating");
    expect(dialog).toHaveClass("w-[min(84vw,1120px)]", "h-[min(82dvh,780px)]", "rounded-panel", "border", "border-border", "shadow-[var(--shadow-dialog)]");
    expect(dialog).not.toHaveClass("inset-0");
    const close = within(dialog).getAllByRole("button", { name: "Close" });
    expect(close).toHaveLength(1);
    expect(close[0]).toHaveClass("rounded-xs");
    const scrim = document.querySelector<HTMLElement>('[data-slot="dialog-overlay"]')!;
    expect(scrim).toHaveClass("inset-x-0", "top-0", "bottom-0", "bg-[rgb(28_25_23_/_0.3)]");
    await userEvent.setup({ pointerEventsCheck: 0 }).click(scrim);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("opens a chat image attachment in the lightbox, not a side preview", () => {
    render(<AttachmentList attachments={[{ id: ID, name: "screen.png", path: `/uploads/${ID}/screen.png`, size: 2048, mime: "image/png" }]} />);
    fireEvent.click(screen.getByRole("button", { name: /screen\.png/ }));
    expect(screen.getByRole("dialog", { name: "screen.png" }).querySelector("[data-image-stage]")).not.toBeNull();
  });
});
