import { basename } from "node:path";
import type { Ledger } from "../../shared/index.ts";
import { ENV_SESSION_OWNER_TAG, TERMINAL_REAP_RETRY_MS } from "../../shared/limits.ts";
import { createDefaultPtyDriver, scanTaggedProcesses, reapTaggedProcesses, runsInsideRoots } from "../platform/index.ts";
import type { ProcessLedger } from "../process-ledger.ts";
import type { Db } from "../store/index.ts";
import { createTerminalManager, TerminalManagerError } from "./manager.ts";

export async function startProjectTerminals(db: Db, ledger: Ledger, processLedger: ProcessLedger, tagNonce: string, log: (line: string) => void) {
  let retry: NodeJS.Timeout | undefined;
  let recovery: Promise<void> | undefined;
  let closing = false;
  const scheduleRetry = () => {
    if (closing || retry) return;
    retry = setTimeout(() => {
      retry = undefined;
      recovery = (recovery ?? Promise.resolve()).then(() => { if (!closing) return recover(); }).catch(onFailure);
    }, TERMINAL_REAP_RETRY_MS).unref();
  };
  function onFailure(error: unknown) {
    log(error instanceof Error ? error.message : String(error));
    scheduleRetry();
  }
  const reapTagged = async (tag: string, roots: readonly string[]) => {
    let incomplete = false;
    const result = await reapTaggedProcesses(tag, {
      individualPids: true,
      select: (proc) => runsInsideRoots(proc, roots),
      onUnreadableEnvironment(_pid, cwd) {
        if (cwd === null || runsInsideRoots({ cwd }, roots)) incomplete = true;
      },
    });
    if (!incomplete && !result.scanFailed && !result.uncheckedCwd && !result.survivingPids.length) return;
    scheduleRetry();
    if (result.scanFailed) throw new Error("Terminal cleanup could not read the process table");
    if (incomplete) throw new Error("Terminal cleanup could not verify all process environments");
    if (result.uncheckedCwd) throw new Error("Terminal cleanup could not verify a process working directory");
    throw new Error(`Terminal cleanup left processes: ${result.survivingPids.join(", ")}`);
  };
  async function recover() {
    let incomplete = false;
    const stale = await scanTaggedProcesses(`:${tagNonce}`, {
      onUnreadableEnvironment() { incomplete = true; },
    });
    if (!stale) throw new Error("Terminal recovery could not read the process table");
    const active = manager.activeTagIds();
    for (const tag of new Set(stale.map((proc) => proc.tag))) {
      const match = /^term([1-9]\d*):([1-9]\d*):/.exec(tag);
      if (!match || active.has(Number(match[1]))) continue;
      const row = db.get<{ path: string }>("SELECT path FROM project_folders WHERE id = ?", Number(match[2]));
      if (row) await reapTagged(tag, [row.path]).catch(onFailure);
    }
    if (incomplete) throw new Error("Terminal recovery could not verify all process environments");
  }
  const manager = createTerminalManager({
    db,
    folders: {
      resolve(pmId, folderId) {
        const row = db.get<{ folderId: number; cwd: string; archived: number | null; removed: number | null }>(
          `SELECT f.id AS folderId, f.path AS cwd, a.archived_at AS archived, f.removed_at AS removed
           FROM project_folders f JOIN projects p ON p.id = f.project_id LEFT JOIN pm_archives a ON a.pm_id = p.pm_id
           WHERE p.pm_id = ? AND ((? IS NULL AND f.removed_at IS NULL) OR f.id = ?)
           ORDER BY f.is_main DESC, f.id LIMIT 1`, pmId, folderId ?? null, folderId ?? null);
        if (row && row.removed !== null) throw new TerminalManagerError("conflict", 409, "Project folder was detached");
        return row ? { pmId, ...row, folderName: basename(row.cwd), archived: row.archived !== null } : null;
      },
    },
    ptyDriver: createDefaultPtyDriver(), tagNonce, processLedger, reapTagged, log,
    ...(process.env[ENV_SESSION_OWNER_TAG] ? { parentTag: process.env[ENV_SESSION_OWNER_TAG] } : {}),
  });
  await recover().catch(onFailure);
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
  return { ...manager, async shutdown() {
    closing = true;
    clearTimeout(retry);
    unsubscribe();
    await recovery;
    await manager.shutdown();
  } };
}
