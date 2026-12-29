import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { STAGED_IMAGE_PREVIEW_CACHE_MAX, STAGED_SLOTS_MAX } from "./limits.ts";
import { useStagingStore, type StagedFiles } from "./upload.ts";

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

describe("files still on their way to a draft", () => {
  const image = (name: string) => new File(["image"], name, { type: "image/png" });
  const names = (staged: StagedFiles) => staged.files.map(({ file }) => file.name);
  /** One draft on screen, as it was before anything was added to it. */
  function shown() {
    const create = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:test/1");
    const { result, unmount } = renderHook(() => {
      const store = useStagingStore<string>();
      return { store, draft: store.of("shown") };
    });
    return { result, unmount, create, before: result.current.draft };
  }
  /** Pushes everything that is bounded past its bound. */
  const fillUp = ({ store }: ReturnType<typeof shown>["result"]["current"]) => act(() => {
    for (let i = 0; i <= STAGED_SLOTS_MAX; i++) store.of(String(i)).add([new File(["x"], "other.txt")]);
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it.each([["empty", false], ["evicted", true]])("arrive although its slot is %s", (_how, filled) => {
    const { result, before } = shown();
    if (filled) act(() => before.add([image("first.png")]));
    fillUp(result.current);
    expect(names(result.current.draft)).toEqual([]);
    act(() => before.add([image("late.png")]));
    act(() => result.current.draft.add([image("later.png")]));
    expect(names(result.current.draft)).toEqual(["late.png", "later.png"]);
    expect(result.current.draft.owner).toBe(before.owner);
  });

  it.each([["empty", false], ["evicted", true]])("are not taken in once it ended, although its slot was %s", async (_how, filled) => {
    const { result, before, create } = shown();
    if (filled) act(() => before.add([image("first.png")]));
    fillUp(result.current);
    create.mockClear();
    act(() => result.current.store.retain((key) => key !== "shown"));
    const next = result.current.draft;
    expect(next.owner).not.toBe(before.owner);
    await act(async () => {
      before.add([image("late.png")]);
      before.add(Promise.resolve({ files: [image("later.png")], skipped: ["a folder was skipped"] }));
      before.track(Promise.reject(new Error("late")));
    });
    expect(result.current.draft).toBe(next);
    expect([names(next), next.busy, next.notice, create.mock.calls]).toEqual([[], false, null, []]);
    act(() => next.add([image("new.png")]));
    expect(names(result.current.draft)).toEqual(["new.png"]);
  });

  it("leave no image behind when they come after the page is gone", () => {
    const { unmount, before, create } = shown();
    unmount();
    before.add([image("late.png")]);
    expect(create).not.toHaveBeenCalled();
  });
});

it("refuses the next desktop attachment without evicting any other draft", () => {
  const { result } = renderHook(() => useStagingStore<number>(true));
  const slot = (n: number) => result.current.of(n);
  const add = (n: number) => slot(n).add([new File(["x"], n + ".txt")]);
  act(() => { for (let i = 0; i <= STAGED_SLOTS_MAX; i++) add(i); });
  expect(slot(STAGED_SLOTS_MAX).notice?.message).toMatch(/Files not added/);
  expect(slot(STAGED_SLOTS_MAX).files).toHaveLength(0);
  for (let i = 0; i < STAGED_SLOTS_MAX; i++) expect(slot(i).files[0]?.file.name).toBe(i + ".txt");
  act(() => { slot(0).remove(slot(0).files[0]!.key); add(STAGED_SLOTS_MAX); });
  expect(slot(STAGED_SLOTS_MAX).files).toHaveLength(1);
});
