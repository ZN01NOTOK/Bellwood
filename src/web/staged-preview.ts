// Invariant: only StagedPreviewPool allocates and revokes browser object URLs for staged composer images, bounded by STAGED_IMAGE_PREVIEW_CACHE_MAX.
import type { PreviewFile } from "./components/FilePreview.tsx";
import type { StagedFile } from "./upload.ts";

export interface StagedPreviewPoolOptions {
  max?: number;
  createObjectURL?: (blob: Blob) => string;
  revokeObjectURL?: (url: string) => void;
  onEvict?: (key: string) => void;
}

export interface StagedPreviewPool {
  /**
   * Precondition: key identifies a staged file in the composer tray.
   * Postcondition: returns an existing or newly created object URL for image files, or null for non-images or when URL creation is unavailable.
   */
  acquire(key: string, file: File): string | null;

  /**
   * Postcondition: revokes and deletes the cached object URL for key if present; no-op otherwise.
   */
  release(key: string): void;

  /**
   * Postcondition: returns true iff key currently holds a live object URL in the pool.
   */
  has(key: string): boolean;

  /**
   * Postcondition: revokes every tracked object URL and empties the pool.
   */
  clear(): void;

  /** Current number of live object URLs held by the pool. */
  readonly size: number;
}

/**
 * Precondition: file is a browser File selected, pasted, or dropped into the composer.
 * Postcondition: returns the normalized lowercase essence of file.type when non-empty, falling back to sentFileMime(file.name).
 */
export function stagedFileMime(_file: Pick<File, "name" | "type">): string {
  throw new Error("Not implemented");
}

/**
 * Precondition: file is a staged composer File.
 * Postcondition: returns true iff stagedFileMime(file) is a displayable image MIME type.
 */
export function isStagedImageFile(_file: Pick<File, "name" | "type">): boolean {
  throw new Error("Not implemented");
}

/**
 * Precondition: options.max, when given, is a positive upper bound (defaults to STAGED_IMAGE_PREVIEW_CACHE_MAX).
 * Postcondition: returns an LRUCache-backed pool that revokes object URLs on release, eviction, and clear.
 */
export function createStagedPreviewPool(_options?: StagedPreviewPoolOptions): StagedPreviewPool {
  throw new Error("Not implemented");
}

/**
 * Precondition: item is a StagedFile with a live previewUrl (blob: or data:).
 * Postcondition: returns a PreviewFile with target === null so staged files never invoke daemon reveal/open endpoints.
 */
export function stagedPreviewFileOf(_item: StagedFile): PreviewFile | null {
  throw new Error("Not implemented");
}
