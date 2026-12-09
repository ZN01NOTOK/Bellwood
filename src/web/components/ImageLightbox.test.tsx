import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { serverInfoFor } from "../../shared/index.ts";
import { ServerInfoProvider } from "../server-info.tsx";
import { Dialog, DialogContent } from "../ui/dialog.tsx";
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

// The 1000x800 window leaves an 840x656 fit box, so this image opens at exactly 50% and pans on both axes at 100%.
function openLightbox(onOpenChange: (open: boolean) => void = () => {}) {
  render(
    <ServerInfoProvider value={serverInfoFor("darwin")}>
      <ImageLightbox file={file} open onOpenChange={onOpenChange} />
    </ServerInfoProvider>,
  );
  const dialog = screen.getByRole("dialog", { name: "screen.png" });
  const img = within(dialog).getByRole("img", { name: "screen.png" });
  Object.defineProperty(img, "naturalWidth", { value: 1680 });
  Object.defineProperty(img, "naturalHeight", { value: 1312 });
  fireEvent.load(img);
  const level = () => within(dialog).getByRole("status", { name: "Zoom level" }).textContent;
  return { dialog, img, level, stage: dialog.querySelector<HTMLElement>("[data-image-stage]")! };
}

const user = () => userEvent.setup({ pointerEventsCheck: 0 });

describe("ImageLightbox", () => {
  it("opens the image fitted inside a box smaller than the window and steps with the zoom pill, Fit, and 1:1", () => {
    const { dialog, img, level } = openLightbox();
    expect(level()).toBe("50%");
    expect(img).toHaveStyle({ width: "840px", height: "656px" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Zoom in" }));
    expect(level()).toBe("63%");
    fireEvent.click(within(dialog).getByRole("button", { name: "Actual size" }));
    expect(level()).toBe("100%");
    expect(within(dialog).getByRole("button", { name: "Actual size" })).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(within(dialog).getByRole("button", { name: "Zoom out" }));
    expect(level()).toBe("80%");
    fireEvent.click(within(dialog).getByRole("button", { name: "Fit" }));
    expect(level()).toBe("50%");
    expect(within(dialog).getByRole("button", { name: "Fit" })).toHaveAttribute("aria-pressed", "true");
  });

  it("lays the name and size, Close, zoom pill, and file actions over the scrim as separate solid controls", () => {
    const { dialog } = openLightbox();
    expect(within(dialog).getByText("screen.png", { selector: ".image-lightbox-title span span" })).toBeInTheDocument();
    expect(within(dialog).getByText("2.0 KB")).toBeInTheDocument();
    expect(within(dialog).getAllByRole("button", { name: "Close" })).toHaveLength(1);
    const zoom = within(dialog).getByRole("group", { name: "Zoom" });
    expect(zoom).toHaveClass("image-lightbox-dock");
    const actions = within(dialog).getByRole("group", { name: "File actions" });
    expect(actions).toHaveClass("image-lightbox-dock");
    expect(within(actions).getByRole("link", { name: /Download/ })).toHaveAttribute("download", "screen.png");
    for (const control of [...within(zoom).getAllByRole("button"), ...within(actions).getAllByRole("button"), within(actions).getByRole("link")]) {
      expect(control).toHaveClass("lightbox-control");
    }
  });

  it("titles each file action so the icon-only narrow dock still names it on hover", () => {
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

  it("zooms at the pointer on wheel, pans a zoomed image by dragging, and double-click on the image swaps Fit and 100%", () => {
    const { img, level, stage } = openLightbox();
    const wheel = new WheelEvent("wheel", { deltaY: -200, clientX: 500, clientY: 400, bubbles: true, cancelable: true });
    act(() => {
      stage.dispatchEvent(wheel);
    });
    expect(wheel.defaultPrevented).toBe(true);
    expect(parseInt(level()!, 10)).toBeGreaterThan(50);

    fireEvent.doubleClick(img, { clientX: 500, clientY: 400 });
    expect(level()).toBe("100%");
    expect(stage).toHaveAttribute("data-pannable");
    fireEvent.pointerDown(img, { pointerId: 1, button: 0, clientX: 500, clientY: 400 });
    fireEvent.pointerMove(stage, { pointerId: 1, clientX: 600, clientY: 450 });
    fireEvent.pointerUp(stage, { pointerId: 1, clientX: 600, clientY: 450 });
    expect(img.style.transform).toBe("translate(calc(-50% + 100px), calc(-50% + 50px))");
    fireEvent.pointerDown(img, { pointerId: 2, button: 0, clientX: 0, clientY: 0 });
    fireEvent.pointerMove(stage, { pointerId: 2, clientX: 5_000, clientY: 5_000 });
    expect(img.style.transform).toBe("translate(calc(-50% + 340px), calc(-50% + 256px))");

    fireEvent.doubleClick(img, { clientX: 500, clientY: 400 });
    expect(level()).toBe("50%");
    expect(stage).not.toHaveAttribute("data-pannable");
  });

  it("drops the framed window for one dark scrim over the whole app window with the image floating on it", () => {
    const { dialog, stage } = openLightbox();
    expect(dialog).toHaveAttribute("data-lightbox");
    expect(dialog).not.toHaveAttribute("data-floating");
    expect(dialog).toHaveClass("inset-0");
    expect(dialog).not.toHaveClass("border", "bg-panel", "rounded-panel", "shadow-[var(--shadow-dialog)]");
    expect(dialog.querySelector("header")).toBeNull();
    expect(stage).toHaveClass("image-lightbox-stage");
    const scrim = document.querySelector<HTMLElement>('[data-slot="dialog-overlay"]')!;
    expect(scrim).toHaveClass("inset-x-0", "top-0", "bottom-0", "bg-[rgb(20_17_15_/_0.82)]");
    expect(scrim).not.toHaveClass("bg-[rgb(28_25_23_/_0.3)]");
  });

  it("closes on a press of the blank scrim around the image", async () => {
    const onOpenChange = vi.fn();
    const { stage } = openLightbox(onOpenChange);
    await user().click(stage);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("stays open when the press lands on the image or on any control", async () => {
    const onOpenChange = vi.fn();
    const { dialog, img } = openLightbox(onOpenChange);
    await user().click(img);
    await user().click(within(dialog).getByRole("button", { name: "Zoom in" }));
    await user().click(within(dialog).getByRole("button", { name: "Fit" }));
    await user().click(within(dialog).getByRole("status", { name: "Zoom level" }));
    await user().click(within(dialog).getByText("screen.png", { selector: ".image-lightbox-title span span" }));
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it("stays open after a pan drag is released, whether it started on the image or on the blank scrim", () => {
    const onOpenChange = vi.fn();
    const { dialog, img, stage } = openLightbox(onOpenChange);
    fireEvent.click(within(dialog).getByRole("button", { name: "Actual size" }));
    fireEvent.pointerDown(img, { pointerId: 1, button: 0, clientX: 500, clientY: 400 });
    fireEvent.pointerMove(stage, { pointerId: 1, clientX: 560, clientY: 420 });
    fireEvent.pointerUp(stage, { pointerId: 1, clientX: 560, clientY: 420 });
    fireEvent.click(stage, { clientX: 560, clientY: 420 });
    fireEvent.pointerDown(stage, { pointerId: 2, button: 0, clientX: 20, clientY: 20 });
    fireEvent.pointerMove(stage, { pointerId: 2, clientX: 80, clientY: 60 });
    fireEvent.pointerUp(stage, { pointerId: 2, clientX: 80, clientY: 60 });
    fireEvent.click(stage, { clientX: 80, clientY: 60 });
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it("leaves ordinary dialogs on the warm 30% scrim inside their framed card", () => {
    render(
      <Dialog open>
        <DialogContent title="Rename">body</DialogContent>
      </Dialog>,
    );
    const dialog = screen.getByRole("dialog", { name: "Rename" });
    expect(dialog).toHaveClass("rounded-panel", "border", "border-border", "bg-background");
    expect(dialog).not.toHaveAttribute("data-lightbox");
    expect(document.querySelector('[data-slot="dialog-overlay"]')).toHaveClass("bg-[rgb(28_25_23_/_0.3)]");
  });

  it("opens a chat image attachment in the lightbox, not a side preview", () => {
    render(<AttachmentList attachments={[{ id: ID, name: "screen.png", path: `/uploads/${ID}/screen.png`, size: 2048, mime: "image/png" }]} />);
    fireEvent.click(screen.getByRole("button", { name: /screen\.png/ }));
    expect(screen.getByRole("dialog", { name: "screen.png" }).querySelector("[data-image-stage]")).not.toBeNull();
  });
});
