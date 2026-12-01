import { win32 } from "node:path";

/** Windows PATH directories as the shell sees them: trimmed, unquoted, with empty and non-absolute entries dropped. */
export function winPathEntries(envPath: string | undefined): string[] {
  const dirs: string[] = [];
  for (const raw of (envPath ?? "").split(win32.delimiter)) {
    const dir = raw.trim().replace(/^"(.*)"$/, "$1").trim();
    if (dir && win32.isAbsolute(dir)) dirs.push(dir);
  }
  return dirs;
}
