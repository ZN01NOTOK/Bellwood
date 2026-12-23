import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** What the unfinished desktop leaves in a build: the key of its choice and the words of its way back. */
export const PROGRESS_ENTRY_MARKS = ["agent-hub.desktopProgress.v1", "Back to current desktop"];

/** The built files that lead into the unfinished desktop. Only the private progress build may have any. */
export function progressEntryFiles(dist: string): string[] {
  if (!existsSync(dist)) return [];
  return readdirSync(dist, { recursive: true, encoding: "utf8" })
    .filter((file) => /\.(?:js|html)$/.test(file))
    .filter((file) => {
      const text = readFileSync(join(dist, file), "utf8");
      return PROGRESS_ENTRY_MARKS.some((mark) => text.includes(mark));
    });
}
