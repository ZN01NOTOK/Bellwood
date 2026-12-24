import { formatBytes } from "../../upload.ts";

export function storageSize(bytes: number) {
  const gb = bytes / 1024 ** 3;
  return gb < 1 ? formatBytes(bytes) : gb.toFixed(1) + " GB";
}
