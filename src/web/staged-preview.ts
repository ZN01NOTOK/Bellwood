import { LRUCache } from "lru-cache";
import { isImageMime, sentFileMime } from "../shared/index.ts";
import type { PreviewFile } from "./components/FilePreview.tsx";
import { STAGED_IMAGE_PREVIEW_CACHE_MAX } from "./limits.ts";
import type { StagedFile } from "./upload.ts";

interface StagedPreviewPoolOptions {
  max?: number;
  createObjectURL?: ((blob: Blob) => string) | undefined;
  revokeObjectURL?: (url: string) => void;
  onEvict?: (key: string) => void;
}

export function stagedFileMime(file: Pick<File, "name" | "type">): string {
  return file.type.split(";", 1)[0]?.trim().toLowerCase() || sentFileMime(file.name);
}

export function isStagedImageFile(file: Pick<File, "name" | "type">): boolean {
  return isImageMime(stagedFileMime(file));
}

export function createStagedPreviewPool(options: StagedPreviewPoolOptions = {}) {
  const create = "createObjectURL" in options ? options.createObjectURL : URL.createObjectURL?.bind(URL);
  const revoke = options.revokeObjectURL ?? URL.revokeObjectURL?.bind(URL);
  const urls = new LRUCache<string, string>({
    max: options.max ?? STAGED_IMAGE_PREVIEW_CACHE_MAX,
    dispose(url, key, reason) {
      revoke?.(url);
      if (reason === "evict") options.onEvict?.(key);
    },
  });
  return {
    acquire(key: string, file: File): string | null {
      const prev = urls.get(key);
      if (prev) return prev;
      if (!create || !isStagedImageFile(file)) return null;
      const url = create(file);
      urls.set(key, url);
      return url;
    },
    release: (key: string) => { urls.delete(key); },
    clear: () => urls.clear(),
    has: (key: string) => urls.has(key),
    get size() { return urls.size; },
  };
}

export function stagedPreviewFileOf(item: StagedFile): PreviewFile | null {
  return item.previewUrl ? { name: item.file.name, mime: stagedFileMime(item.file), size: item.file.size, url: item.previewUrl, target: null } : null;
}
