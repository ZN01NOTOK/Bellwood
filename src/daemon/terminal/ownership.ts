import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";
import { TERMINAL_OPEN_REQUESTS_MAX } from "../../shared/limits.ts";
import { parseTerminalOwnerTag } from "../platform/process-tag.ts";
import { writeFileAtomicSyncWithRetry } from "../platform/win32/fs-safe.ts";

const records = z.array(z.tuple([z.string(), z.number().int().positive()])).max(TERMINAL_OPEN_REQUESTS_MAX);

// A home tag has no project ID, and even a folder tag can disappear during an incomplete scan.
export function terminalOwners(nonce: string, file?: string) {
  const saved = file && existsSync(file) ? records.parse(JSON.parse(readFileSync(file, "utf8"))) : [];
  const owners = new Map(saved.filter(([tag]) => parseTerminalOwnerTag(tag)?.nonce === nonce));
  function update(tag: string, pmId?: number) {
    const old = owners.get(tag);
    if (old === pmId) return;
    if (pmId === undefined) owners.delete(tag);
    else owners.set(tag, pmId);
    try {
      if (owners.size > TERMINAL_OPEN_REQUESTS_MAX) throw new Error("Too many unresolved terminal owners");
      if (file) writeFileAtomicSyncWithRetry(file, JSON.stringify([...owners]), { mode: 0o600, fsync: true });
    } catch (error) {
      if (old === undefined) owners.delete(tag);
      else owners.set(tag, old);
      throw error;
    }
  }
  return {
    tags: () => owners.keys(),
    blocks: (pmId: number) => [...owners.values()].includes(pmId),
    claim: (tag: string, pmId: number) => update(tag, pmId),
    release: (tag: string) => update(tag),
  };
}
