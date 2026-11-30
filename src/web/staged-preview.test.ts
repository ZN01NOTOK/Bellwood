import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { STAGED_IMAGE_PREVIEW_CACHE_MAX, STAGED_SLOTS_MAX } from "./limits.ts";
import {
  createStagedPreviewPool,
  isStagedImageFile,
  stagedFileMime,
  stagedPreviewFileOf,
  type StagedPreviewUrlApi,
} from "./staged-preview.ts";
import { useStagingStore } from "./upload.ts";

const PNG_HEADER = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function imageFile(name: string, type = "image/png", bytes: Uint8Array<ArrayBuffer> = PNG_HEADER): File {
  return new File([bytes], name, { type });
}

function textFile(name: string, content = "hello", type = "text/plain"): File {
  return new File([content], name, { type });
}

function makeFakeUrlApi(): { api: StagedPreviewUrlApi; created: string[]; revoked: string[] } {
  let seq = 0;
  const created: string[] = [];
  const revoked: string[] = [];
  const api: StagedPreviewUrlApi = {
    createObjectURL: vi.fn(() => {
      const url = `blob:http://localhost:4317/staged-${++seq}`;
      created.push(url);
      return url;
    }),
    revokeObjectURL: vi.fn((url: string) => {
      revoked.push(url);
    }),
  };
  return { api, created, revoked };
}

function stubGlobalObjectUrls() {
  const { api, created, revoked } = makeFakeUrlApi();
  const createSpy = vi.spyOn(URL, "createObjectURL").mockImplementation((obj) => api.createObjectURL(obj as Blob));
  const revokeSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation((url) => api.revokeObjectURL(url));
  return {
    created,
    revoked,
    restore: () => {
      createSpy.mockRestore();
      revokeSpy.mockRestore();
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("stagedFileMime and isStagedImageFile", () => {
  it("normalizes image MIME types including uppercase and parameters, even without a file extension", () => {
    const pasted = new File([PNG_HEADER], "clipboard", { type: "IMAGE/PNG; charset=utf-8" });
    expect(stagedFileMime(pasted)).toBe("image/png");
    expect(isStagedImageFile(pasted)).toBe(true);
  });

  it("falls back to extension lookup when browser File.type is empty or generic", () => {
    const upperJpg = new File([PNG_HEADER], "PHOTO.JPG", { type: "" });
    const svg = new File(["<svg/>"], "diagram.svg", { type: "application/octet-stream" });
    const heic = new File([PNG_HEADER], "phone.heic", { type: "image/heic" });
    expect(stagedFileMime(upperJpg)).toBe("image/jpeg");
    expect(isStagedImageFile(upperJpg)).toBe(true);
    expect(stagedFileMime(svg)).toBe("image/svg+xml");
    expect(isStagedImageFile(svg)).toBe(true);
    expect(stagedFileMime(heic)).toBe("image/heic");
    expect(isStagedImageFile(heic)).toBe(true);
  });

  it("classifies non-image files as non-images", () => {
    for (const f of [
      textFile("notes.txt"),
      new File(["%PDF"], "report.pdf", { type: "application/pdf" }),
      new File(["mp4"], "clip.mp4", { type: "video/mp4" }),
      new File(["bin"], "archive.zip", { type: "" }),
    ]) {
      expect(isStagedImageFile(f), f.name).toBe(false);
    }
  });
});

describe("createStagedPreviewPool", () => {
  it("creates one object URL per image key, reuses it on repeat acquire, and revokes on release", () => {
    const { api, created, revoked } = makeFakeUrlApi();
    const pool = createStagedPreviewPool({ max: 8, urls: api });
    const f1 = imageFile("shot.png");
    const f2 = imageFile("shot.png");

    const u1 = pool.acquire("k1", f1);
    const u1Again = pool.acquire("k1", f1);
    const u2 = pool.acquire("k2", f2);

    expect(u1).toBe(created[0]);
    expect(u1Again).toBe(u1);
    expect(u2).toBe(created[1]);
    expect(u2).not.toBe(u1);
    expect(pool.size).toBe(2);
    expect(pool.has("k1")).toBe(true);

    pool.release("k1");
    expect(revoked).toEqual([u1]);
    expect(pool.has("k1")).toBe(false);
    expect(pool.has("k2")).toBe(true);

    pool.clear();
    expect(revoked).toEqual([u1, u2]);
    expect(pool.size).toBe(0);
  });

  it("returns null for non-image files or when URL.createObjectURL is unavailable", () => {
    const { api, created } = makeFakeUrlApi();
    const pool = createStagedPreviewPool({ max: 8, urls: api });
    expect(pool.acquire("doc-1", textFile("notes.txt"))).toBeNull();
    expect(created).toHaveLength(0);

    const noApiPool = createStagedPreviewPool({ max: 8, urls: null });
    expect(noApiPool.acquire("img-1", imageFile("shot.png"))).toBeNull();
    expect(noApiPool.size).toBe(0);
  });

  it("enforces LRU eviction at max capacity, revoking evicted URLs and notifying onEvict", () => {
    const { api, created, revoked } = makeFakeUrlApi();
    const evicted: string[] = [];
    const pool = createStagedPreviewPool({ max: 3, urls: api, onEvict: (key) => evicted.push(key) });

    const u1 = pool.acquire("k1", imageFile("1.png"))!;
    const u2 = pool.acquire("k2", imageFile("2.png"))!;
    pool.acquire("k3", imageFile("3.png"));
    // Refresh k1 so k2 becomes least recently used.
    expect(pool.acquire("k1", imageFile("1.png"))).toBe(u1);
    pool.acquire("k4", imageFile("4.png"));

    expect(pool.size).toBe(3);
    expect(pool.has("k2")).toBe(false);
    expect(pool.has("k1")).toBe(true);
    expect(evicted).toEqual(["k2"]);
    expect(revoked).toEqual([u2]);
    expect(created).toHaveLength(4);
  });

  it("defaults max capacity to STAGED_IMAGE_PREVIEW_CACHE_MAX under one-month volume", () => {
    const { api, revoked } = makeFakeUrlApi();
    const pool = createStagedPreviewPool({ urls: api });
    const total = STAGED_IMAGE_PREVIEW_CACHE_MAX + 25;
    for (let i = 0; i < total; i++) {
      pool.acquire(`k-${i}`, imageFile(`shot-${i}.png`));
    }
    expect(pool.size).toBe(STAGED_IMAGE_PREVIEW_CACHE_MAX);
    expect(revoked).toHaveLength(25);
  });
});

describe("stagedPreviewFileOf", () => {
  it("builds a local PreviewFile with target null and normalized MIME", () => {
    const file = new File([PNG_HEADER], "SCREENSHOT.PNG", { type: "" });
    const preview = stagedPreviewFileOf({ key: "k1", file, previewUrl: "blob:http://localhost:4317/staged-1" });
    expect(preview).toEqual({
      name: "SCREENSHOT.PNG",
      mime: "image/png",
      size: PNG_HEADER.byteLength,
      url: "blob:http://localhost:4317/staged-1",
      target: null,
    });
  });
});

describe("useStagingStore preview URL ownership and bounds", () => {
  it("creates blob URLs for staged images, sets null for non-images, and revokes on remove, removeSent, retain, and unmount", () => {
    const { created, revoked } = stubGlobalObjectUrls();
    const { result, unmount } = renderHook(() => useStagingStore<string>());

    const imgA = imageFile("a.png");
    const imgB = imageFile("b.png");
    const doc = textFile("readme.txt");

    act(() => {
      result.current.of("conv-1").add([imgA, doc, imgB]);
    });
    const conv1 = result.current.of("conv-1");
    expect(conv1.files).toHaveLength(3);
    expect(created).toHaveLength(2);
    expect(conv1.files[0]!.previewUrl).toBe(created[0]);
    expect(conv1.files[1]!.previewUrl).toBeNull();
    expect(conv1.files[2]!.previewUrl).toBe(created[1]);

    // Reference stays stable when slot has not changed.
    expect(result.current.of("conv-1")).toBe(conv1);

    // Removing imgA revokes only imgA.
    act(() => {
      result.current.of("conv-1").remove(conv1.files[0]!.key);
    });
    expect(revoked).toEqual([created[0]]);

    // Sending imgB revokes imgB.
    act(() => {
      result.current.of("conv-1").removeSent([imgB]);
    });
    expect(revoked).toEqual([created[0], created[1]]);

    // Retaining only conv-1 drops conv-2 and revokes conv-2's URLs.
    act(() => {
      result.current.of("conv-2").add([imageFile("c.png")]);
      result.current.of("conv-3").add([imageFile("d.png")]);
    });
    act(() => {
      result.current.retain((key) => key !== "conv-2");
    });
    expect(result.current.of("conv-2").files).toHaveLength(0);
    expect(revoked).toContain(created[2]);
    expect(revoked).not.toContain(created[3]);

    // Unmount revokes any remaining live URLs.
    unmount();
    expect(revoked).toContain(created[3]);
  });

  it("bounds idle conversation slots to STAGED_SLOTS_MAX without evicting a busy slot, and re-hydrates evicted preview URLs via ensurePreviews", () => {
    const { created, revoked } = stubGlobalObjectUrls();
    const { result } = renderHook(() => useStagingStore<string>());

    // Mark slot-busy as uploading so slot eviction must skip it.
    let resolveBusy!: () => void;
    const busyPromise = new Promise<void>((resolve) => {
      resolveBusy = resolve;
    });
    act(() => {
      result.current.of("slot-busy").add([imageFile("busy.png")]);
      result.current.of("slot-busy").track(busyPromise);
    });

    // Stage images across more than STAGED_SLOTS_MAX slots (10 images in early slots exceed STAGED_IMAGE_PREVIEW_CACHE_MAX too).
    const totalSlots = STAGED_SLOTS_MAX + 12;
    act(() => {
      for (let i = 0; i < totalSlots; i++) {
        result.current.of(`slot-${i}`).add([imageFile(`img-${i}.png`), imageFile(`img-${i}-b.png`)]);
      }
    });

    // Busy slot survived eviction; earliest idle slot was evicted and revoked.
    expect(result.current.of("slot-busy").files).toHaveLength(1);
    expect(result.current.of("slot-0").files).toHaveLength(0);
    expect(revoked.length).toBeGreaterThan(0);

    // Find a surviving older slot whose previewUrl was LRU-evicted past STAGED_IMAGE_PREVIEW_CACHE_MAX, and re-hydrate it.
    const survivingSlotKey = `slot-${totalSlots - 40}`;
    const beforeRehydrate = result.current.of(survivingSlotKey);
    expect(beforeRehydrate.files).toHaveLength(2);
    expect(beforeRehydrate.files.every((f) => f.previewUrl === null)).toBe(true);

    const createdBefore = created.length;
    act(() => {
      beforeRehydrate.ensurePreviews?.();
    });
    const afterRehydrate = result.current.of(survivingSlotKey);
    expect(afterRehydrate.files.every((f) => typeof f.previewUrl === "string" && f.previewUrl.startsWith("blob:"))).toBe(true);
    expect(created.length).toBe(createdBefore + 2);

    resolveBusy();
  });
});
