import { MAX_VENDOR_SYNC_MCP_ITEMS, MAX_VENDOR_SYNC_SKILL_ITEMS, choiceHolds, type VendorSyncBinding, type VendorSyncChoice, type VendorSyncPreviewResponse } from "../../shared/index.ts";
import type { Db } from "../store/index.ts";

function keys(preview: VendorSyncPreviewResponse) {
  return {
    mcp: new Set(preview.mcpServers.map(item => item.key)),
    skill: new Set(preview.skills.map(item => item.key)),
  };
}

type ChoiceRow = Pick<VendorSyncChoice, "kind" | "key" | "choice"> & { bound_to: string | null };

/** Leaves out what no longer counts, so that a page which goes by the key alone does not turn on another app's connector. */
export function choicesFor(db: Db, preview: VendorSyncPreviewResponse): VendorSyncChoice[] {
  const available = keys(preview);
  const hostBound = new Map(preview.mcpServers.map(item => [item.key, item.hostBound]));
  return db.all<ChoiceRow>("SELECT kind, key, choice, bound_to FROM vendor_sync_choices")
    .map(({ bound_to, ...item }): VendorSyncChoice => ({ ...item, ...(bound_to !== null && { boundTo: JSON.parse(bound_to) as VendorSyncBinding }) }))
    .filter(item => available[item.kind].has(item.key) && (item.kind === "skill" || choiceHolds(item, hostBound.get(item.key))));
}

export function saveChoice(db: Db, preview: VendorSyncPreviewResponse, item: VendorSyncChoice, now: number): boolean {
  const available = keys(preview);
  if (!available[item.kind].has(item.key)) return false;
  const limits = { mcp: MAX_VENDOR_SYNC_MCP_ITEMS, skill: MAX_VENDOR_SYNC_SKILL_ITEMS };
  db.transaction(() => {
    const entries = db.all<VendorSyncChoice>("SELECT kind, key FROM vendor_sync_choices ORDER BY updated_at ASC, key");
    for (const kind of ["mcp", "skill"] as const) {
      const rows = entries.filter(row => row.kind === kind);
      const missing = rows.filter(row => !available[kind].has(row.key));
      const adding = item.kind === kind && !rows.some(row => row.key === item.key);
      // A truncated scan cannot prove absence. Only evict if a new choice needs the space.
      const count = preview.truncated ? Math.max(0, rows.length + Number(adding) - limits[kind]) : missing.length;
      for (const row of missing.slice(0, count)) db.run("DELETE FROM vendor_sync_choices WHERE kind = ? AND key = ?", kind, row.key);
    }
    db.run("INSERT OR REPLACE INTO vendor_sync_choices (kind, key, choice, bound_to, updated_at) VALUES (?, ?, ?, ?, ?)", item.kind, item.key, item.choice, item.boundTo ? JSON.stringify(item.boundTo) : null, now);
  });
  return true;
}
