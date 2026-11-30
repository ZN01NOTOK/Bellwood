import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { STAGED_IMAGE_PREVIEW_CACHE_MAX, STAGED_SLOTS_MAX } from "./limits.ts";
import { useStagingStore } from "./upload.ts";

describe("draft attachment ownership", () => {
  it("recreates evicted image URLs on return and revokes only the removed duplicate", () => {
    let sequence = 0;
    const create = vi.spyOn(URL, "createObjectURL").mockImplementation(() => "blob:test/" + ++sequence);
    const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const { result, unmount } = renderHook(() => useStagingStore<string>());
    const slot = (id: string) => result.current.of(id);
    const image = () => new File(["image"], "image.png", { type: "image/png" });
    try {
      act(() => { slot("first").add([image(), image()]); });
      const first = slot("first").files[0]!;
      act(() => { slot("first").remove(first.key); });
      expect(revoke.mock.calls).toEqual([[first.previewUrl]]);
      act(() => {
        for (let i = 0; i < STAGED_IMAGE_PREVIEW_CACHE_MAX / 2; i++) slot(String(i)).add([image(), image()]);
      });
      expect(slot("first").files[0]!.previewUrl).toBeNull();
      act(() => { slot("first").ensurePreviews?.(); });
      expect(slot("first").files[0]!.previewUrl).toBeTruthy();
      act(() => { result.current.retain(key => key === "first"); });
      expect(create.mock.calls.length - revoke.mock.calls.length).toBe(1);
      act(() => { slot("first").removeSent(slot("first").files.map(item => item.file)); });
      expect(create.mock.calls.length).toBe(revoke.mock.calls.length);
    } finally { unmount(); create.mockRestore(); revoke.mockRestore(); }
  });

  it("caps idle drafts while retaining an upload and ignores its settlement after conversation deletion", async () => {
    const { result } = renderHook(() => useStagingStore<number>());
    let reject!: (e: Error) => void;
    const upload = new Promise<void>((_, fail) => { reject = fail; });
    const slot = (id: number) => result.current.of(id);
    act(() => {
      slot(0).track(upload);
      for (let i = 1; i <= STAGED_SLOTS_MAX + 1; i++) slot(i).add([new File(["x"], "draft.txt")]);
    });
    expect(slot(1).files).toHaveLength(0);
    expect(slot(0).busy).toBe(true);
    act(() => { result.current.retain(id => id !== 0); });
    await act(async () => { reject(new Error("stale upload")); await upload.catch(() => {}); });
    expect(slot(0).notice).toBeNull();
  });
});
