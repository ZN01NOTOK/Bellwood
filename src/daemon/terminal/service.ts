import { basename } from "node:path";
import type { Ledger } from "../../shared/index.ts";
import { ENV_SESSION_OWNER_TAG } from "../../shared/limits.ts";
import { createDefaultPtyDriver, scanTaggedProcesses, reapTaggedProcesses } from "../platform/index.ts";
import type { ProcessLedger } from "../process-ledger.ts";
import type { Db } from "../store/index.ts";
import { createTerminalManager } from "./manager.ts";

export async function startProjectTerminals(db: Db, ledger: Ledger, processLedger: ProcessLedger, tagNonce: string, log: (line: string) => void) {
  const reapTagged = async (tag: string) => {
    const result = await reapTaggedProcesses(tag);
    if (result.survivingPids.length) throw new Error(`Terminal cleanup left processes: ${result.survivingPids.join(", ")}`);
  };
  const stale = await scanTaggedProcesses(`:${tagNonce}`) ?? [];
  for (const tag of new Set(stale.map((p) => p.tag).filter((token) => /^term[1-9]\d*:/.test(token)))) await reapTagged(tag);
  const manager = createTerminalManager({
    folders: {
      resolve(pmId, folderId) {
        const row = db.get<{ folderId: number; cwd: string; archived: number | null }>(
          `SELECT f.id AS folderId, f.path AS cwd, a.archived_at AS archived
           FROM project_folders f JOIN projects p ON p.id = f.project_id LEFT JOIN pm_archives a ON a.pm_id = p.pm_id
           WHERE p.pm_id = ? AND f.removed_at IS NULL AND (? IS NULL OR f.id = ?)
           ORDER BY f.is_main DESC, f.id LIMIT 1`, pmId, folderId ?? null, folderId ?? null);
        return row ? { pmId, ...row, folderName: basename(row.cwd), archived: row.archived !== null } : null;
      },
    },
    ptyDriver: createDefaultPtyDriver(), tagNonce, processLedger, reapTagged, log,
    ...(process.env[ENV_SESSION_OWNER_TAG] ? { parentTag: process.env[ENV_SESSION_OWNER_TAG] } : {}),
  });
  const unsubscribe = ledger.onChange((change) => {
    if (change.type === "pm.updated" && change.data.pm.archivedAt != null) {
      void manager.onPmArchived(change.data.pm.id).catch((err) => log(String(err)));
    }
    if (change.type === "folders.updated") {
      const { projectId, folders } = change.data;
      const pm = db.get<{ pm_id: number }>("SELECT pm_id FROM projects WHERE id = ?", projectId);
      for (const t of pm ? manager.list(pm.pm_id) : []) {
        if (t.status === "running" && !folders.some((f) => f.id === t.folderId)) void manager.onFolderDetached(t.pmId, t.folderId).catch((err) => log(String(err)));
      }
    }
  });
  return { ...manager, async shutdown() { unsubscribe(); await manager.shutdown(); } };
}
