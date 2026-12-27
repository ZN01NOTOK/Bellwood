import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach } from "vitest";
import type { AgentVendor } from "../../src/shared/index.ts";
import type { RealCliSessionHandle } from "./types.ts";
import { probeRealCli, resolveRequiredRealCliVendors } from "./vendors.ts";

export function registerRealCliCleanup(): RealCliSessionHandle[] {
  const handles: RealCliSessionHandle[] = [];
  afterEach(async () => {
    while (handles.length > 0) {
      await handles.pop()!.close();
    }
  });
  return handles;
}

export const TOOL_VENDORS: readonly AgentVendor[] = ["claude", "codex", "agy", "pi", "deepseek", "opencode", "kimi"];

export type SkipCtx = { skip: (note?: string) => never };

export function requireOrSkipVendor(ctx: SkipCtx, vendor: AgentVendor): void {
  const required = new Set(resolveRequiredRealCliVendors());
  const probe = probeRealCli(vendor);
  if (probe.installed && probe.support === "full") return;
  if (required.has(vendor)) {
    throw new Error(`Required real CLI vendor "${vendor}" is unavailable: ${probe.reason}`);
  }
  ctx.skip(`Real CLI vendor "${vendor}" is not installed: ${probe.reason}`);
}

export function dbPathOf(handle: RealCliSessionHandle): string {
  return join(handle.isolated.dataDir, "state", "hub.sqlite");
}

export function readDbSingle<T>(dbPath: string, sql: string, ...params: Array<string | number>): T | undefined {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db.prepare(sql).get(...params) as T | undefined;
  } finally {
    db.close();
  }
}
