import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { IMAGE_LOADING_DELAY_MS } from "../limits.ts";
import { ManagedImage } from "./ManagedImage.tsx";

const saved = "/d/peer/api/uploads/0123456789abcdef/item.png?inline=1";

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("reserves slow feedback and fade for managed images that miss the delay", async () => {
  vi.useFakeTimers();
  const view = render(<ManagedImage frame="thumb" src={saved} alt="item" />);
  const image = screen.getByRole("img");
  await act(async () => { await vi.advanceTimersByTimeAsync(IMAGE_LOADING_DELAY_MS - 1); });
  fireEvent.load(image);
  await act(async () => { await vi.advanceTimersByTimeAsync(IMAGE_LOADING_DELAY_MS); });
  expect(image).toHaveAttribute("data-image-phase", "ready");
  expect(screen.queryByRole("status")).toBeNull();
  view.rerender(<ManagedImage frame="thumb" src={saved + "&next=1"} alt="item" />);
  await act(async () => { await vi.advanceTimersByTimeAsync(IMAGE_LOADING_DELAY_MS); });
  expect(screen.getByRole("status")).toHaveAccessibleName("Loading image");
  const slow = screen.getByRole("img");
  fireEvent.load(slow);
  expect(slow).toHaveAttribute("data-image-phase", "fade");
  expect(screen.queryByRole("status")).toBeNull();
});

it.each(["https://example.com/api/uploads/123/x.png", "blob:https://example.com/id", "/api/other/test.png"])("never probes or changes an unmanaged source %s", src => {
  const probe = vi.spyOn(globalThis, "fetch");
  render(<ManagedImage frame="preview" src={src} alt="item" />);
  fireEvent.error(screen.getByRole("img"));
  expect(probe).not.toHaveBeenCalled();
  expect(screen.queryByRole("button")).toBeNull();
});

it("retries project previews without probing or opening a parent action", () => {
  const probe = vi.spyOn(globalThis, "fetch");
  const open = vi.fn();
  render(
    <div onClick={open}>
      <ManagedImage frame="preview" src="/d/peer/api/pms/1/files/content?path=item.png" alt="item"
        render={image => <button onClick={open}>{image}</button>} />
    </div>,
  );
  fireEvent.error(screen.getByRole("img"));
  fireEvent.click(screen.getByRole("button", { name: "Retry image" }));
  expect(screen.getByRole("img").getAttribute("src")).toContain("path=item.png&retry=1");
  expect(open).not.toHaveBeenCalled();
  expect(probe).not.toHaveBeenCalled();
});

it("cancels an obsolete stored-copy probe and ignores a late missing response", async () => {
  let resolve!: (response: Response) => void;
  const late = new Promise<Response>(done => { resolve = done; });
  const probe = vi.spyOn(globalThis, "fetch").mockReturnValue(late);
  render(<ManagedImage frame="lightbox" src={saved} alt="item" />);
  fireEvent.error(screen.getByRole("img"));
  fireEvent.click(screen.getByRole("button", { name: "Retry image" }));
  expect(probe.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  await act(async () => resolve(Response.json({ code: "not_found" }, { status: 404 })));
  expect(screen.getByRole("img").getAttribute("src")).toContain("inline=1&retry=1");
  expect(screen.queryByText("File expired")).toBeNull();
});
