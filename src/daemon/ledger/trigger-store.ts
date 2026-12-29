import { triggerEventsEnabled } from "./trigger-event-gate.ts";
import type { HubArgs } from "../../shared/hub.ts";
import type { PmId, TaskGraphId, WorkerId } from "../../shared/domain.ts";
import { TRIGGERS_RETAIN_MS, TRIGGERS_RETAIN_PER_PM, WORKER_PURGE_BATCH_ROWS } from "../../shared/limits.ts";
import type { TriggerEvent, TriggerEventKind, TriggerEventRule } from "../../shared/trigger-event.ts";
import type { TriggerId, TriggerLastStatus, TriggerRecord, TriggerStatus } from "../../shared/trigger.ts";
import { CODE_TRIGGER_PREFIX, type Db } from "../store/index.ts";
import { userVersion } from "../store/migrate.ts";
import { fail, type Pending } from "./context.ts";
import { requestDigest } from "./work-requests.ts";

// Invariant: a trigger is enabled only while its status is `active`. `revision` changes whenever a running command or an
// armed clock must not outlive the write, so a late result of an older revision changes nothing.

export interface TriggerDbRow {
  immediate?: number;
  dispatch_status?: "unknown" | "suppressed" | null;
  event_json?: string | null;
  id: number;
  pm_id: number;
  revision: number;
  name: string;
  command: string;
  body: string;
  enabled: number;
  status: string;
  once: number;
  max_per_hour: number;
  expires_at: number | null;
  next_fire_at: number | null;
  last_fire_at: number | null;
  last_status: string | null;
  last_error: string | null;
  last_message_id: number | null;
  graph_id: number | null;
  worker_id: number | null;
  created_at: number;
  updated_at: number;
}

export function toTrigger(row: TriggerDbRow): TriggerRecord {
  const event = row.event_json == null ? null : JSON.parse(row.event_json) as TriggerEvent;
  return {
    ...(row.immediate === 1 && { immediate: true }),
    id: row.id, pmId: row.pm_id, revision: row.revision, name: row.name, command: row.command, body: row.body,
    ...(event === null ? {} : { event, command: `[event: ${event.kind}]` }),
    enabled: row.enabled === 1, status: row.status as TriggerStatus, once: row.once === 1, maxPerHour: row.max_per_hour,
    expiresAt: row.expires_at, nextFireAt: row.next_fire_at, lastFireAt: row.last_fire_at,
    lastStatus: row.dispatch_status ?? row.last_status as TriggerLastStatus | null, lastError: row.last_error, lastMessageId: row.last_message_id,
    graphId: row.graph_id, workerId: row.worker_id, createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

export function triggerRow(db: Db, id: TriggerId): TriggerDbRow | null {
  return db.get<TriggerDbRow>(`${TRIGGER_SELECT} WHERE t.id = ?`, id) ?? null;
}

export function createTriggerOnceIn(db: Db, pmId: PmId, clientId: string, args: HubArgs<"trigger.add">, create: () => TriggerRecord) {
  const digest = requestDigest("trigger.add", args);
  const prior = db.get<{ digest: string; trigger_id: number }>(
    "SELECT digest, trigger_id FROM trigger_create_requests WHERE pm_id = ? AND client_id = ?", pmId, clientId,
  );
  if (prior) {
    if (prior.digest !== digest) throw fail("conflict", "The previous submission created a trigger. Check it before creating another.");
    const row = triggerRow(db, prior.trigger_id);
    if (!row) throw fail("conflict", "This trigger was already created and deleted.");
    return toTrigger(row);
  }
  const trigger = create();
  db.run("INSERT INTO trigger_create_requests(pm_id, client_id, digest, trigger_id) VALUES (?, ?, ?, ?)", pmId, clientId, digest, trigger.id);
  return trigger;
}

export function deleteTriggerIn(db: Db, id: TriggerId, now: number) {
  db.run(`UPDATE messages SET meta=json_set(meta,'$.once',json('true')) WHERE id IN
    (SELECT last_message_id FROM triggers WHERE id=? AND once=1) AND meta->>'$.event'='trigger.fire'`, id);
  db.run("DELETE FROM triggers WHERE id = ?", id);
  const receipt = db.get<{ pm_id: number }>("UPDATE trigger_create_requests SET removed_at = ? WHERE trigger_id = ? RETURNING pm_id", now, id);
  if (receipt) trimRemovedReceipts(db, receipt.pm_id);
}

function trimRemovedReceipts(db: Db, pmId: PmId) {
  db.run(`DELETE FROM trigger_create_requests WHERE trigger_id IN (
    SELECT trigger_id FROM trigger_create_requests WHERE pm_id = ? AND removed_at IS NOT NULL
    ORDER BY removed_at DESC, trigger_id DESC LIMIT -1 OFFSET ?)`, pmId, TRIGGERS_RETAIN_PER_PM);
}

// Older daemons can delete rules without dating their receipts, so retention starts at discovery.
export function reconcileTriggerReceipts(db: Db, now: number) {
  // Pre-upgrade retention can open a ledger from before creation receipts existed.
  if (userVersion(db) < 88) return;
  let after = 0;
  for (;;) {
    const rows = db.transaction(() => {
      const marked = db.all<{ trigger_id: number; pm_id: PmId }>(`
        UPDATE trigger_create_requests SET removed_at = ? WHERE trigger_id IN (
          SELECT trigger_id FROM trigger_create_requests r WHERE trigger_id > ? AND removed_at IS NULL
            AND NOT EXISTS (SELECT 1 FROM triggers WHERE id = r.trigger_id)
          ORDER BY trigger_id LIMIT ?
        ) RETURNING trigger_id, pm_id`, now, after, WORKER_PURGE_BATCH_ROWS);
      for (const pmId of new Set(marked.map(row => row.pm_id))) trimRemovedReceipts(db, pmId);
      return marked;
    });
    if (rows.length < WORKER_PURGE_BATCH_ROWS) return;
    after = Math.max(...rows.map(row => row.trigger_id));
  }
}

const STOP = "revision = revision + 1, enabled = 0";
const CLOSE_LINKED = `UPDATE triggers SET ${STOP}, status = 'closed', next_fire_at = NULL, updated_at = NEW.updated_at`;

/**
 * Postcondition: a graph leaving active or a Worker ending closes its unfinished triggers, and archiving a PM pauses its
 * enabled ones, in the same write whichever writer made the change.
 */
export function installTriggerLinkClose(db: Db): void {
  db.exec(`DROP TRIGGER IF EXISTS ${CODE_TRIGGER_PREFIX}triggers_close_with_graph;
CREATE TRIGGER ${CODE_TRIGGER_PREFIX}triggers_close_with_graph
AFTER UPDATE OF status ON task_graphs WHEN OLD.status = 'active' AND NEW.status <> 'active'
BEGIN
  ${CLOSE_LINKED} WHERE graph_id = NEW.id AND status = 'active';
END;
DROP TRIGGER IF EXISTS ${CODE_TRIGGER_PREFIX}triggers_close_with_worker;
CREATE TRIGGER ${CODE_TRIGGER_PREFIX}triggers_close_with_worker
AFTER UPDATE OF status ON workers WHEN OLD.status <> 'ended' AND NEW.status = 'ended'
BEGIN
  ${CLOSE_LINKED} WHERE worker_id = NEW.id AND status = 'active';
END;
DROP TRIGGER IF EXISTS ${CODE_TRIGGER_PREFIX}triggers_pause_with_pm;
CREATE TRIGGER ${CODE_TRIGGER_PREFIX}triggers_pause_with_pm
AFTER INSERT ON pm_archives
BEGIN
  UPDATE triggers SET ${STOP}, updated_at = NEW.archived_at WHERE pm_id = NEW.pm_id AND enabled = 1;
END;
DROP TRIGGER IF EXISTS ${CODE_TRIGGER_PREFIX}cancel_event_runs;
CREATE TRIGGER ${CODE_TRIGGER_PREFIX}cancel_event_runs
AFTER UPDATE OF revision ON triggers WHEN NEW.revision <> OLD.revision AND EXISTS (SELECT 1 FROM trigger_events WHERE trigger_id = OLD.id)
BEGIN
  UPDATE trigger_events SET check_failures = 0 WHERE trigger_id = NEW.id;
  UPDATE trigger_event_runs SET status = 'cancelled',
    detail = CASE WHEN detail IS NOT NULL THEN json_set(detail, '$.updatedAt', NEW.updated_at, '$.reason', 'rule_changed') END
    WHERE trigger_id = NEW.id AND revision = OLD.revision AND status IN ('checking', 'prepared');
END;`);
}

/** True when an enabled trigger is linked to task graph `g`: its delivery waits on the trigger instead of on the PM. */
export const GRAPH_TRIGGER_SQL = "EXISTS (SELECT 1 FROM triggers tr WHERE tr.graph_id = g.id AND tr.enabled = 1)";

/** True when an enabled trigger is linked to Worker `w`: its report waits on the trigger instead of on the PM. */
export const WORKER_TRIGGER_SQL = "EXISTS (SELECT 1 FROM triggers tr WHERE tr.worker_id = w.id AND tr.enabled = 1)";

/** The newest enabled trigger linked to each graph. */
export function graphTriggersOf(db: Db, graphIds: readonly TaskGraphId[]): Map<TaskGraphId, { triggerId: TriggerId; name: string }> {
  if (graphIds.length === 0) return new Map();
  const rows = db.all<{ graph_id: number; id: number; name: string }>(
    "SELECT graph_id, id, name FROM triggers WHERE enabled = 1 AND graph_id IN (SELECT value FROM json_each(?)) ORDER BY id",
    JSON.stringify(graphIds),
  );
  return new Map(rows.map((row) => [row.graph_id, { triggerId: row.id, name: row.name }]));
}

/** The newest enabled trigger linked to each of this PM's Workers. */
export function workerTriggersOf(db: Db, pmId: PmId): Map<WorkerId, TriggerId> {
  const rows = db.all<{ worker_id: number; id: number }>(
    "SELECT worker_id, id FROM triggers WHERE pm_id = ? AND enabled = 1 AND worker_id IS NOT NULL ORDER BY id", pmId,
  );
  return new Map(rows.map((row) => [row.worker_id, row.id]));
}

export function waitingTriggersOf(db: Db, pmId: PmId): TriggerRecord[] {
  return db.all<TriggerDbRow>(`${TRIGGER_SELECT} WHERE t.pm_id = ? AND t.enabled = 1 AND t.once = 1 ORDER BY t.id`, pmId).map(toTrigger);
}

const IN_FLIGHT_SQL = "EXISTS (SELECT 1 FROM messages m WHERE m.id = t.last_message_id AND m.status IN ('queued', 'delivered', 'processing'))";

export function hasPendingTriggerMessage(db: Db, id: TriggerId): boolean {
  return db.get(`SELECT 1 FROM triggers t WHERE t.id = ? AND ${IN_FLIGHT_SQL}`, id) !== undefined;
}

/** A queued fire is stale once its trigger is gone or closed, or the graph or Worker it was linked to has ended. */
export function isTriggerFireCurrent(db: Db, triggerId: TriggerId): boolean {
  return db.get(
    `SELECT 1 FROM triggers t
       LEFT JOIN task_graphs g ON g.id = t.graph_id
       LEFT JOIN workers k ON k.id = t.worker_id
      WHERE t.id = ? AND t.status <> 'closed'
        AND (t.graph_id IS NULL OR g.status = 'active') AND (t.worker_id IS NULL OR k.status = 'open' OR (t.once=1 AND t.status='completed'))`,
    triggerId,
  ) !== undefined;
}

/**
 * Postcondition: deletes at most maxRows finished triggers older than `TRIGGERS_RETAIN_MS` or beyond the newest
 * `TRIGGERS_RETAIN_PER_PM` of their PM. Paused and failed standing rules stay, as does one whose message is still unread.
 */
export function pruneTriggersIn(db: Db, p: Pending, now: number, maxRows: number): number {
  const removed = db.run(`DELETE FROM trigger_create_requests WHERE trigger_id IN (
    SELECT trigger_id FROM trigger_create_requests WHERE removed_at < ? LIMIT ?)`, now - TRIGGERS_RETAIN_MS, maxRows).changes;
  const expired = removed + expireEventTriggersIn(db, p, now, maxRows - removed);
  maxRows -= expired;
  const rows = db.all<{ id: number }>(
    `SELECT t.id FROM (
       SELECT id, last_message_id, updated_at, row_number() OVER (PARTITION BY pm_id ORDER BY updated_at DESC, id DESC) AS recency
         FROM triggers WHERE status IN ('completed', 'expired', 'closed') OR (status = 'failed' AND once = 1)
     ) t
      WHERE (t.updated_at < ? OR t.recency > ?) AND NOT ${IN_FLIGHT_SQL}
      ORDER BY t.updated_at, t.id LIMIT ?`,
    now - TRIGGERS_RETAIN_MS, TRIGGERS_RETAIN_PER_PM, maxRows,
  );
  for (const { id } of rows) {
    deleteTriggerIn(db, id, now);
    p.changes.push({ type: "trigger.removed", data: { triggerId: id } });
  }
  return expired + rows.length;
}

export function expireEventTriggersIn(db: Db, p: Pending, now: number, limit: number, pmId?: PmId): number {
  const rows = db.all<{ id: number }>(
    `UPDATE triggers SET ${STOP}, status = 'expired', updated_at = ?
      WHERE id IN (SELECT t.id FROM triggers t JOIN trigger_events e ON e.trigger_id = t.id
        WHERE t.status = 'active' AND t.expires_at <= ? AND (? IS NULL OR t.pm_id = ?) LIMIT ?)
      RETURNING id`,
    now, now, pmId ?? null, pmId ?? null, limit,
  );
  for (const { id } of rows) p.changes.push({ type: "trigger.updated", data: { trigger: toTrigger(triggerRow(db, id)!) } });
  return rows.length;
}

// The legacy last_status column folds both synchronous dispatch outcomes into skipped.
export const TRIGGER_SELECT = `SELECT t.*, e.event_json, EXISTS(SELECT 1 FROM trigger_now WHERE trigger_id=t.id) AS immediate,
  CASE WHEN t.last_status='skipped' AND e.event_json->>'$.kind'='before-worker-start' THEN (
    SELECT CASE WHEN r.fired_at=t.last_fire_at AND r.status IN ('unknown','suppressed') THEN r.status END
    FROM trigger_event_runs r WHERE r.trigger_id=t.id ORDER BY r.id DESC LIMIT 1
  ) END dispatch_status FROM triggers t LEFT JOIN trigger_events e ON e.trigger_id = t.id`;

export function saveTriggerEventIn(db: Db, id: TriggerId, event: TriggerEvent): void {
  const { changes } = db.run(
    `INSERT INTO trigger_events (trigger_id, event_json)
     SELECT id, ? FROM triggers WHERE id = ? AND command = '' AND once = 0 AND worker_id IS NULL AND graph_id IS NULL
     ON CONFLICT(trigger_id) DO UPDATE SET event_json = excluded.event_json`,
    JSON.stringify(event), id,
  );
  if (!changes) throw new Error("Invalid event trigger");
}

export function activeTriggerEvents(db: Db, pmId: PmId, kind: TriggerEventKind, now: number): TriggerEventRule[] {
  if (!triggerEventsEnabled()) return [];
  return db.all<TriggerDbRow>(
    `${TRIGGER_SELECT} WHERE t.pm_id = ? AND t.enabled = 1 AND (t.expires_at IS NULL OR t.expires_at > ?)
      AND json_extract(e.event_json, '$.kind') = ? AND NOT EXISTS (SELECT 1 FROM pm_archives WHERE pm_id = t.pm_id)
      ORDER BY t.id`,
    pmId, now, kind,
  ).map((row) => toTrigger(row) as TriggerEventRule);
}
