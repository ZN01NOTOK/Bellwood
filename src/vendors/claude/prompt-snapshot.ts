import { copyFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";

const SNAPSHOT_FLAG = "--system-prompt-snapshot";

// By default claude keeps sending the system prompt recorded on a conversation's first request, even after --resume.
export const REBUILD_PROMPT_ARGS: readonly string[] = [SNAPSHOT_FLAG, "off"];

// The docs and the changelog disagree on which version added the flag, so trust the CLI's own rejection.
export function rejectsSnapshotFlag(stderr: string): boolean {
  return stderr.includes(`unknown option '${SNAPSHOT_FLAG}'`);
}

function launchedPromptFile(promptFile: string): string {
  return join(dirname(promptFile), "launched-prompt.md");
}

// Every delivery rewrites promptFile, so a running session gets its own copy that stays what its cached prefix was built from.
export function pinLaunchedPrompt(promptFile: string): string {
  const pinned = launchedPromptFile(promptFile);
  copyFileSync(promptFile, pinned);
  return pinned;
}

// A fork must send the prompt its source last launched with to read the source's cache.
export function promptFileForFork(promptFile: string): string {
  const pinned = launchedPromptFile(promptFile);
  return existsSync(pinned) ? pinned : promptFile;
}
