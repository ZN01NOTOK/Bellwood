// Invariant: every object URL created by a StagedPreviewPool is revoked on release, LRU eviction, or clear.
import type { PreviewFile } from "./components/FilePreview.tsx";
import type { StagedFile } from "./upload.ts";

export interface StagedPreviewUrlApi {
  createObjectURL: (blob: Blob) => string;
  revokeObjectURL: (url: string) => void;
}

export interface StagedPreviewPoolOptions {
  max?: number;
  urls?: StagedPreviewUrlApi | null;
  onEvict?: (key: string) => void;
}

export interface StagedPreviewPool {
  readonly size: number;
  acquire: (key: string, file: File) => string | null;
  release: (key: string) => void;
  has: (key: string) => boolean;
  clear: () => void;
}

/**
 * Precondition: file carries a filename and a possibly empty or parameterized MIME string.
 * Postcondition: returns a lowercase MIME type without parameters, preferring an image file.type over sentFileMime(file.name).
 */
export function stagedFileMime(_file: Pick<File, "name" | "type">): string {
  throw new Error("Not implemented");
}

/**
 * Precondition: file carries a filename and a possibly empty MIME string.
 * Postcondition: returns true if and only if stagedFileMime(file) starts with "image/".
 */
export function isStagedImageFile(_file: Pick<File, "name" | "type">): boolean {
  throw new Error("Not implemented");
}

/**
 * Precondition: options.max, when provided, is a positive integer (defaults to STAGED_IMAGE_PREVIEW_CACHE_MAX).
 * Postcondition: returns a bounded LRU pool keyed by StagedFile.key that reuses live object URLs, returns null for
 * non-image files or when URL.createObjectURL is unavailable, and revokes every URL on release, LRU eviction
 * (notifying onEvict), or clear.
 */
export function createStagedPreviewPool(_options?: StagedPreviewPoolOptions): StagedPreviewPool {
  throw new Error("Not implemented");
}

/**
 * Precondition: item is a staged image with a non-empty previewUrl.
 * Postcondition: returns a PreviewFile using item.previewUrl with target set to null and mime from stagedFileMime.
 */
export function stagedPreviewFileOf(_item: StagedFile & { previewUrl: string }): PreviewFile {
  throw new Error("Not implemented");
}
