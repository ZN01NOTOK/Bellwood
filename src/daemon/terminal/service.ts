import { homedir } from "node:os";
import { DESIGN } from "../../shared/terminal.ts";
import type { VendorRuntimeResolver } from "../provider-manager/runtime-resolver.ts";
import { basename } from "node:path";
import type { Ledger } from "../../shared/index.ts";
import { ENV_SESSION_OWNER_TAG, TERMINAL_REAP_RETRY_MS } from "../../shared/limits.ts";
import { createDefaultPtyDriver, parseTerminalOwnerTag, scanTaggedProcesses, reapTaggedProcesses, runsInsideRoots } from "../platform/index.ts";
import type { ProcessLedger } from "../process-ledger.ts";
import type { Db } from "../store/index.ts";
import { createTerminalManager, TerminalManagerError, type TerminalReapScope } from "./manager.ts";
import { terminalOwners } from "./ownership.ts";

export async function startProjectTerminals(
  db: Db,
  ledger: Ledger,
  processLedger: ProcessLedger,
  tagNonce: string,
  log: (line: string) => void,
  userHome: string = homedir(),
  runtime?: Pick<VendorRuntimeResolver, "locateBinary">,
  ownerFile?: string,
) {
  const owners = terminalOwners(tagNonce, ownerFile);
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
  const reapTagged = async (tag: string, scope: TerminalReapScope) => {
    let incomplete = false;
    const result =
      scope.kind === "roots"
        ? await reapTaggedProcesses(tag, {
            individualPids: true,
            select: (proc) => runsInsideRoots(proc, scope.roots),
            onUnreadableEnvironment(_pid, cwd) {
              if (cwd === null || runsInsideRoots({ cwd }, scope.roots)) incomplete = true;
            },
          })
        : await reapTaggedProcesses(tag, { individualPids: true });
    if (!incomplete && !result.scanFailed && !result.uncheckedCwd && !result.survivingPids.length) return owners.release(tag);
    if (result.scanFailed) throw new Error("Terminal cleanup could not read the process table");
    if (incomplete) throw new Error("Terminal cleanup could not verify all process environments");
    if (result.uncheckedCwd) throw new Error("Terminal cleanup could not verify a process working directory");
    throw new Error(`Terminal cleanup left processes: ${result.survivingPids.join(", ")}`);
  };
  async function recover() {
    for (const terminal of manager.list()) {
      if (closing) return;
      if (terminal.cleanupFailed) await manager.retryCleanup(terminal.id).catch(onFailure);
    }
    let incomplete = false;
    const stale = await scanTaggedProcesses(`:${tagNonce}`, {
      onUnreadableEnvironment() { incomplete = true; },
    });
    if (!stale) throw new Error("Terminal recovery could not read the process table");
    const active = manager.activeTagIds();
    for (const tag of new Set([...owners.tags(), ...stale.map((proc) => proc.tag)])) {
      if (closing) return;
      const parsed = parseTerminalOwnerTag(tag);
      if (!parsed || parsed.nonce !== tagNonce || active.has(parsed.terminalId)) continue;
      if (parsed.scope?.kind === "folder") {
        const row = db.get<{ path: string; pmId: number }>(
          "SELECT f.path, p.pm_id AS pmId FROM project_folders f JOIN projects p ON p.id = f.project_id WHERE f.id = ?", parsed.scope.folderId);
        if (row) {
          owners.claim(tag, row.pmId);
          await reapTagged(tag, { kind: "roots", roots: [row.path] }).catch(onFailure);
        }
      } else if (parsed.scope?.kind === "home") {
        await reapTagged(tag, { kind: "exclusive_tag" }).catch(onFailure);
      }
    }
    if (incomplete) throw new Error("Terminal recovery could not verify all process environments");
  }
  const manager = createTerminalManager({
    owners,
    designBinary: () => runtime?.locateBinary(DESIGN.vendor) ?? null,
    db,
    targets: {
      resolve(pmId, requested, opts) {
        const pm = db.get<{ id: number; archived: number | null }>(
          "SELECT p.id, a.archived_at AS archived FROM pms p LEFT JOIN pm_archives a ON a.pm_id = p.id WHERE p.id = ?",
          pmId,
        );
        if (!pm) return null;
        const archived = pm.archived !== null;
        if (requested?.kind === "folder") {
          const row = db.get<{ folderId: number; cwd: string; removed: number | null }>(
            `SELECT f.id AS folderId, f.path AS cwd, f.removed_at AS removed
             FROM project_folders f JOIN projects p ON p.id = f.project_id
             WHERE p.pm_id = ? AND f.id = ? LIMIT 1`,
            pmId,
            requested.folderId,
          );
          if (!row) return null;
          if (row.removed !== null) throw new TerminalManagerError("conflict", 409, "Project folder was detached");
          return { pmId, target: { kind: "folder", folderId: row.folderId }, folderName: basename(row.cwd), cwd: row.cwd, archived };
        }
        const activeMain = db.get<{ folderId: number; cwd: string }>(
          `SELECT f.id AS folderId, f.path AS cwd
           FROM project_folders f JOIN projects p ON p.id = f.project_id
           WHERE p.pm_id = ? AND p.status = 'active' AND f.removed_at IS NULL
           ORDER BY f.is_main DESC, f.id LIMIT 1`,
          pmId,
        );
        if (requested?.kind === "home") {
          if (activeMain && !opts?.allowExistingHome) throw new TerminalManagerError("conflict", 409, "Project folder is attached");
          return { pmId, target: { kind: "home" }, folderName: "~", cwd: userHome, archived };
        }
        if (activeMain) {
          return { pmId, target: { kind: "folder", folderId: activeMain.folderId }, folderName: basename(activeMain.cwd), cwd: activeMain.cwd, archived };
        }
        return { pmId, target: { kind: "home" }, folderName: "~", cwd: userHome, archived };
      },
    },
    ptyDriver: createDefaultPtyDriver(), tagNonce, processLedger, log,
    reapTagged: (tag, scope) => reapTagged(tag, scope).catch((error) => { scheduleRetry(); throw error; }),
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
        if (t.status === "running" && t.folderId !== null && !folders.some((f) => f.id === t.folderId)) {
          void manager.onFolderDetached(t.pmId, t.folderId).catch((err) => log(String(err)));
        }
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
