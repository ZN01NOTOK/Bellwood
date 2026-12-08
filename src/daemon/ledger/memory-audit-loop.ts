import type { MessageId, PmId, SessionId } from "../../shared/domain.ts";
import type { DeliveredMemoryReminderOwner } from "../../shared/driver.ts";
import { MEMORY_AUDIT_TICK_MS, MEMORY_REMINDER_REPEAT_MS } from "../../shared/limits.ts";
import { localDayFromMs, memoryOwnerKey, type MemoryOwnerKey, type WorkerRoleId } from "../../shared/memory.ts";
import type { MemoryAudit } from "../../shared/memory-audit.ts";
import { HUB_COMMAND, LOG_PREFIX } from "../../shared/names.ts";
import { auditProjectMemories } from "../memory/shared-audit.ts";
import type { MemoryStore } from "../memory/store.ts";
import type { Db } from "../store/index.ts";

export interface MemoryAuditReminderPayload {
  readonly text: string;
  readonly owners: readonly DeliveredMemoryReminderOwner[];
}

export interface MemoryAuditTickDeps {
  readonly db: Db;
  readonly memoryStore: MemoryStore;
  readonly reconcilePmMemoryIndex?: (pmId: PmId) => unknown;
  readonly reconcileRoleMemoryIndex?: (roleId: WorkerRoleId) => unknown;
}

export interface MemoryAuditLoop {
  tick(): void;
  stop(): void;
}

interface DueAuditRow {
  owner_key: string;
  digest: string;
  finding_count: number;
  role_name: string | null;
}

function formatReminderLine(rows: readonly DueAuditRow[]): string {
  const total = rows.reduce((sum, row) => sum + row.finding_count, 0);
  const parts: string[] = [];
  let hasPm = false;
  let hasRole = false;
  for (const row of rows) {
    if (row.owner_key.startsWith("pm:")) {
      hasPm = true;
      parts.push(`你的记忆 ${row.finding_count} 项`);
    } else if (row.owner_key.startsWith("role:")) {
      hasRole = true;
      const label = row.role_name ? `角色“${row.role_name}”` : `角色 #${row.owner_key.slice("role:".length)}`;
      parts.push(`${label} ${row.finding_count} 项`);
    }
  }
  const action =
    hasPm && hasRole
      ? `跑 ${HUB_COMMAND} memory show 或 ${HUB_COMMAND} role show <名字> 看详情。`
      : hasRole
        ? `跑 ${HUB_COMMAND} role show <名字> 看详情。`
        : `跑 ${HUB_COMMAND} memory show 看详情。`;
  return `【系统】记忆体检有 ${total} 项待整理（${parts.join("，")}），${action}`;
}

export function memoryAuditReminderFor(db: Db, sessionId: SessionId, nowMs: number): MemoryAuditReminderPayload | null {
  const session = db.get<{ pm_id: PmId }>(
    "SELECT pm_id FROM agent_sessions WHERE id = ? AND role = 'pm' AND pm_id IS NOT NULL",
    sessionId,
  );
  if (session === undefined) return null;
  const rows = db.all<DueAuditRow>(
    `SELECT m.owner_key, m.digest, m.finding_count, r.name AS role_name
       FROM memory_audit_state m
       LEFT JOIN worker_roles r ON m.owner_key = 'role:' || r.id
      WHERE m.pm_id = ?
        AND NOT EXISTS (SELECT 1 FROM pm_archives a WHERE a.pm_id = m.pm_id)
        AND (m.owner_key LIKE 'pm:%' OR (r.id IS NOT NULL AND r.archived_at IS NULL))
        AND (m.notified_at IS NULL OR (? - m.notified_at) >= ?)
      ORDER BY m.owner_key`,
    session.pm_id,
    nowMs,
    MEMORY_REMINDER_REPEAT_MS,
  );
  if (rows.length === 0) return null;
  return {
    text: formatReminderLine(rows),
    owners: rows.map((row) => ({ ownerKey: row.owner_key as MemoryOwnerKey, digest: row.digest })),
  };
}

export function recordMemoryReminderDeliveredIn(
  db: Db,
  messageId: MessageId,
  owners: readonly DeliveredMemoryReminderOwner[],
  nowMs: number,
): void {
  for (const owner of owners) {
    db.run(
      `UPDATE memory_audit_state
          SET notified_at = ?, notified_message_id = ?, updated_at = ?
        WHERE owner_key = ? AND digest = ?`,
      nowMs,
      messageId,
      nowMs,
      owner.ownerKey,
      owner.digest,
    );
  }
}

export function rollbackMemoryReminderIn(
  db: Db,
  sessionId: SessionId,
  messageIds: readonly MessageId[],
  nowMs: number,
): void {
  if (messageIds.length === 0) return;
  db.run(
    `UPDATE memory_audit_state
        SET notified_at = NULL, notified_message_id = NULL, updated_at = ?
      WHERE pm_id = (SELECT pm_id FROM agent_sessions WHERE id = ? AND role = 'pm' AND pm_id IS NOT NULL)
        AND notified_message_id IS NOT NULL
        AND notified_message_id IN (
          SELECT m.id FROM messages m
           WHERE m.id IN (SELECT value FROM json_each(?))
             AND m.session_id = ?
             AND m.status = 'delivered'
        )`,
    nowMs,
    sessionId,
    JSON.stringify(messageIds),
    sessionId,
  );
}

export function rollbackRestartMemoryRemindersIn(db: Db, nowMs: number): void {
  db.run(
    `UPDATE memory_audit_state
        SET notified_at = NULL, notified_message_id = NULL, updated_at = ?
      WHERE notified_message_id IS NOT NULL
        AND notified_message_id IN (SELECT id FROM messages WHERE status = 'delivered')`,
    nowMs,
  );
}

export function applyMemoryAuditOutcomeIn(
  db: Db,
  ownerKey: MemoryOwnerKey,
  pmId: PmId,
  audit: MemoryAudit,
  nowMs: number,
): void {
  if (audit.findings.length === 0) {
    db.run("DELETE FROM memory_audit_state WHERE owner_key = ?", ownerKey);
    return;
  }
  const existing = db.get<{ digest: string }>("SELECT digest FROM memory_audit_state WHERE owner_key = ?", ownerKey);
  if (existing !== undefined && existing.digest === audit.digest) return;
  db.run(
    `INSERT INTO memory_audit_state (
       owner_key, pm_id, digest, finding_count, first_seen_at, notified_at, notified_message_id, updated_at
     ) VALUES (?, ?, ?, ?, ?, NULL, NULL, ?)
     ON CONFLICT (owner_key) DO UPDATE SET
       pm_id = excluded.pm_id,
       digest = excluded.digest,
       finding_count = excluded.finding_count,
       first_seen_at = excluded.first_seen_at,
       notified_at = NULL,
       notified_message_id = NULL,
       updated_at = excluded.updated_at`,
    ownerKey,
    pmId,
    audit.digest,
    audit.findings.length,
    nowMs,
    nowMs,
  );
}

export function syncProjectMemoryAudits(
  deps: Pick<MemoryAuditTickDeps, "db" | "memoryStore">,
  pmId: PmId,
  nowMs: number,
): void {
  const { db, memoryStore } = deps;
  const row = db.get<{ persona: string | null }>(
    `SELECT p.persona FROM pms p
      WHERE p.id = ? AND NOT EXISTS (SELECT 1 FROM pm_archives a WHERE a.pm_id = p.id)`,
    pmId,
  );
  if (row === undefined) return;
  const { pmAudit, roleAudits } = auditProjectMemories(db, memoryStore, pmId, row.persona ?? "", localDayFromMs(nowMs));
  const pmOwnerKey = memoryOwnerKey({ kind: "pm", pmId });
  db.transaction(() => {
    const stillActive = db.get(
      "SELECT 1 FROM pms p WHERE p.id = ? AND NOT EXISTS (SELECT 1 FROM pm_archives a WHERE a.pm_id = p.id)",
      pmId,
    );
    if (stillActive === undefined) return;
    applyMemoryAuditOutcomeIn(db, pmOwnerKey, pmId, pmAudit, nowMs);
    for (const { role, audit } of roleAudits) {
      const roleStillActive = db.get(
        `SELECT 1 FROM worker_roles r JOIN projects p ON p.id = r.project_id
          WHERE r.id = ? AND r.archived_at IS NULL AND p.status = 'active'
            AND NOT EXISTS (SELECT 1 FROM pm_archives a WHERE a.pm_id = p.pm_id)`,
        role.id,
      );
      if (roleStillActive === undefined) continue;
      applyMemoryAuditOutcomeIn(db, memoryOwnerKey({ kind: "role", roleId: role.id }), pmId, audit, nowMs);
    }
  });
}

export function syncPmMemoryAudit(deps: Pick<MemoryAuditTickDeps, "db" | "memoryStore">, pmId: PmId, nowMs: number): void {
  syncProjectMemoryAudits(deps, pmId, nowMs);
}

export function syncRoleMemoryAudit(deps: Pick<MemoryAuditTickDeps, "db" | "memoryStore">, roleId: WorkerRoleId, nowMs: number): void {
  const { db } = deps;
  const ownerKey = memoryOwnerKey({ kind: "role", roleId });
  const row = db.get<{ pm_id: PmId; active: number; pm_archived: number }>(
    `SELECT p.pm_id,
            CASE WHEN r.archived_at IS NULL AND p.status = 'active' THEN 1 ELSE 0 END AS active,
            EXISTS (SELECT 1 FROM pm_archives a WHERE a.pm_id = p.pm_id) AS pm_archived
       FROM worker_roles r
       JOIN projects p ON p.id = r.project_id
      WHERE r.id = ?`,
    roleId,
  );
  if (row === undefined || row.active === 0 || row.pm_archived === 1) {
    db.run("DELETE FROM memory_audit_state WHERE owner_key = ?", ownerKey);
  }
  if (row !== undefined && row.pm_archived === 0) {
    syncProjectMemoryAudits(deps, row.pm_id, nowMs);
  }
}

export function runMemoryAuditTick(deps: MemoryAuditTickDeps, nowMs: number): number {
  const { db, memoryStore, reconcilePmMemoryIndex, reconcileRoleMemoryIndex } = deps;
  const activePms = db.all<{ id: PmId }>(
    `SELECT p.id FROM pms p
      WHERE NOT EXISTS (SELECT 1 FROM pm_archives a WHERE a.pm_id = p.id)
      ORDER BY p.id`,
  );
  const today = localDayFromMs(nowMs);
  const audited: Array<{ pmId: PmId; roleId?: WorkerRoleId; ownerKey: MemoryOwnerKey; audit: MemoryAudit }> = [];
  for (const { id: pmId } of activePms) {
    reconcilePmMemoryIndex?.(pmId);
    const fresh = db.get<{ persona: string | null }>(
      `SELECT p.persona FROM pms p
        WHERE p.id = ? AND NOT EXISTS (SELECT 1 FROM pm_archives a WHERE a.pm_id = p.id)`,
      pmId,
    );
    if (fresh === undefined) continue;
    const activeRoleIds = db.all<{ id: WorkerRoleId }>(
      `SELECT r.id
         FROM worker_roles r
         JOIN projects p ON p.id = r.project_id
        WHERE p.pm_id = ? AND p.status = 'active' AND r.archived_at IS NULL
        ORDER BY r.id`,
      pmId,
    );
    for (const { id: roleId } of activeRoleIds) {
      reconcileRoleMemoryIndex?.(roleId);
    }
    const { pmAudit, roleAudits } = auditProjectMemories(db, memoryStore, pmId, fresh.persona ?? "", today);
    audited.push({ pmId, ownerKey: memoryOwnerKey({ kind: "pm", pmId }), audit: pmAudit });
    for (const { role, audit } of roleAudits) {
      audited.push({ pmId, roleId: role.id, ownerKey: memoryOwnerKey({ kind: "role", roleId: role.id }), audit });
    }
  }

  return db.transaction(() => {
    db.run("DELETE FROM memory_audit_state WHERE pm_id IN (SELECT pm_id FROM pm_archives)");
    db.run(
      `DELETE FROM memory_audit_state
        WHERE owner_key LIKE 'role:%'
          AND NOT EXISTS (
            SELECT 1 FROM worker_roles r JOIN projects p ON p.id = r.project_id
             WHERE memory_audit_state.owner_key = 'role:' || r.id
               AND r.archived_at IS NULL
               AND p.status = 'active'
          )`,
    );
    let withFindings = 0;
    for (const item of audited) {
      const stillActive =
        item.roleId === undefined
          ? db.get(
              "SELECT 1 FROM pms p WHERE p.id = ? AND NOT EXISTS (SELECT 1 FROM pm_archives a WHERE a.pm_id = p.id)",
              item.pmId,
            )
          : db.get(
              `SELECT 1 FROM worker_roles r JOIN projects p ON p.id = r.project_id
                WHERE r.id = ? AND r.archived_at IS NULL AND p.status = 'active'
                  AND NOT EXISTS (SELECT 1 FROM pm_archives a WHERE a.pm_id = p.pm_id)`,
              item.roleId,
            );
      if (stillActive === undefined) continue;
      applyMemoryAuditOutcomeIn(db, item.ownerKey, item.pmId, item.audit, nowMs);
      if (item.audit.findings.length > 0) withFindings++;
    }
    return withFindings;
  });
}

export function startMemoryAuditLoop(options: {
  run: (nowMs: number) => number;
  now?: () => number;
  tickMs?: number;
  runOnStart?: boolean;
  log?: (line: string) => void;
}): MemoryAuditLoop {
  const now = options.now ?? Date.now;
  const log = options.log ?? ((line) => console.error(line));
  const every = options.tickMs ?? MEMORY_AUDIT_TICK_MS;
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;

  const tick = (): void => {
    if (stopped) return;
    try {
      options.run(now());
    } catch (error) {
      log(`${LOG_PREFIX} Memory audit check failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  if (options.runOnStart !== false) tick();
  if (every > 0) {
    timer = setInterval(tick, every);
    timer.unref?.();
  }

  return {
    tick,
    stop() {
      stopped = true;
      if (timer !== undefined) {
        clearInterval(timer);
        timer = undefined;
      }
    },
  };
}
