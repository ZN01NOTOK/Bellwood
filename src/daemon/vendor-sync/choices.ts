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
  const limit = { mcp: MAX_VENDOR_SYNC_MCP_ITEMS, skill: MAX_VENDOR_SYNC_SKILL_ITEMS }[item.kind];
  db.transaction(() => {
    const others = db.all<Pick<VendorSyncChoice, "key">>("SELECT key FROM vendor_sync_choices WHERE kind = ? AND key <> ? ORDER BY updated_at ASC, key", item.kind, item.key);
    const missing = others.filter(({ key }) => !available[item.kind].has(key));
    // What a scan does not find can come back, so its choice goes only when a new one needs the space.
    for (const { key } of missing.slice(0, Math.max(0, others.length + 1 - limit))) db.run("DELETE FROM vendor_sync_choices WHERE kind = ? AND key = ?", item.kind, key);
    db.run("INSERT OR REPLACE INTO vendor_sync_choices (kind, key, choice, bound_to, updated_at) VALUES (?, ?, ?, ?, ?)", item.kind, item.key, item.choice, item.boundTo ? JSON.stringify(item.boundTo) : null, now);
  });
  return true;
}
