import { truncateChars, type PmId } from "../../shared/domain.ts";
import {
  TRIGGER_EVENT_RECEIPTS_MAX, TRIGGER_EVENT_REASON_MAX_CHARS, TRIGGER_EVENT_RUNS_MAX, TRIGGER_EVENT_SOURCE_MAX_CHARS,
  TRIGGER_EVENT_WAKE_PER_PM_HOUR, TRIGGER_MAX_PER_HOUR_CAP, TRIGGER_RATE_WINDOW_MS, TRIGGER_SHOW_RUNS_MAX, TRIGGERS_RETAIN_MS,
} from "../../shared/limits.ts";
import type { TriggerId } from "../../shared/trigger.ts";
import type { TriggerEventKey, TriggerEventRun, TriggerEventRunStatus } from "../../shared/trigger-event.ts";
import type { Db } from "../store/index.ts";

export type NewTriggerEventRun = Omit<TriggerEventRun, "id" | "updatedAt">;
export type TriggerEventRunUpdate = Pick<TriggerEventRun, "status" | "updatedAt" | "messageId" | "durationMs" | "reason">;

const counted = (status: TriggerEventRunStatus) => status === "prepared" || status === "sent";

export function triggerEventRateLimit(db: Db, pmId: PmId, triggerId: TriggerId, wake: boolean, now: number): "rule" | "pm" | null {
  const since = now - TRIGGER_RATE_WINDOW_MS;
  if (db.get(
    `SELECT 1 FROM triggers t WHERE t.id = ? AND t.pm_id = ? AND t.max_per_hour <=
      (SELECT count(*) FROM trigger_event_runs WHERE trigger_id = t.id AND counted_at > ?)`,
    triggerId, pmId, since,
  )) return "rule";
  if (wake && db.get(
    `SELECT 1 FROM triggers t JOIN trigger_event_runs r ON r.trigger_id = t.id
      WHERE t.pm_id = ? AND r.wake = 1 AND r.counted_at > ? LIMIT 1 OFFSET ?`,
    pmId, since, TRIGGER_EVENT_WAKE_PER_PM_HOUR - 1,
  )) return "pm";
  return null;
}

function pruneIn(db: Db, id: TriggerId, now: number): void {
  // Keep compact identities past detail eviction, including all reservations still in the rate window.
  db.run(
    `UPDATE trigger_event_runs SET detail = NULL WHERE trigger_id = ? AND id = (
       SELECT id FROM trigger_event_runs WHERE trigger_id = ? ORDER BY id DESC LIMIT 1 OFFSET ?
     )`, id, id, TRIGGER_EVENT_RUNS_MAX,
  );
  db.run(
    `DELETE FROM trigger_event_runs WHERE trigger_id = ? AND id <= (
       SELECT id FROM trigger_event_runs WHERE trigger_id = ? ORDER BY id DESC LIMIT 1 OFFSET ?
     ) AND id NOT IN (SELECT id FROM trigger_event_runs WHERE trigger_id = ? AND counted_at > ? ORDER BY counted_at DESC LIMIT ?)`,
    id, id, TRIGGER_EVENT_RECEIPTS_MAX, id, now - TRIGGER_RATE_WINDOW_MS, TRIGGER_MAX_PER_HOUR_CAP,
  );
  db.run("DELETE FROM trigger_event_runs WHERE trigger_id = ? AND fired_at < ?", id, now - TRIGGERS_RETAIN_MS);
}

function detailOf({ updatedAt, messageId, reason, durationMs }: TriggerEventRunUpdate) {
  return { updatedAt, messageId, reason: reason && truncateChars(reason, TRIGGER_EVENT_REASON_MAX_CHARS), durationMs };
}

export function recordTriggerEventRunIn(db: Db, run: NewTriggerEventRun): number | null {
  const { triggerId, revision, kind, sourceId, firedAt, delivery, status, sourceMessageId, workerId, groupId } = run;
  if (!sourceId || sourceId.length > TRIGGER_EVENT_SOURCE_MAX_CHARS) throw new Error("Invalid trigger event source");
  const detail = { delivery, sourceMessageId, workerId, groupId, ...detailOf({ ...run, updatedAt: firedAt }) };
  const result = db.run(
    `INSERT INTO trigger_event_runs (trigger_id, revision, kind, source_id, status, fired_at, counted_at, wake, detail)
     SELECT t.id, t.revision, ?, ?, ?, ?, ?, ?, ? FROM triggers t JOIN trigger_events e ON e.trigger_id = t.id
     WHERE t.id = ? AND t.pm_id = ? AND t.revision = ? AND t.enabled = 1 AND (t.expires_at IS NULL OR t.expires_at > ?)
       AND json_extract(e.event_json, '$.kind') = ?
     ON CONFLICT(trigger_id, revision, kind, source_id) DO NOTHING`,
    kind, sourceId, status, firedAt, counted(status) ? firedAt : null, Number(delivery === "wake"), JSON.stringify(detail),
    triggerId, run.pmId, revision, firedAt, kind,
  );
  if (!result.changes) return null;
  pruneIn(db, triggerId, firedAt);
  return result.lastInsertRowid;
}

export function updateTriggerEventRunIn(db: Db, id: number, update: TriggerEventRunUpdate): boolean {
  const { status, updatedAt } = update;
  return db.run(
    `UPDATE trigger_event_runs SET status = ?, counted_at = coalesce(counted_at, ?),
       detail = CASE WHEN detail IS NOT NULL THEN json_patch(detail, ?) END
     WHERE id = ? AND (status = 'checking' OR (status = 'prepared' AND ? IN ('sent', 'cancelled', 'failed')))
       AND (? = 'cancelled' OR EXISTS (
         SELECT 1 FROM triggers t WHERE t.id = trigger_event_runs.trigger_id AND t.enabled = 1
           AND t.revision = trigger_event_runs.revision AND (t.expires_at IS NULL OR t.expires_at > ?)
       ))`,
    status, counted(status) ? updatedAt : null, JSON.stringify(detailOf(update)), id, status, status, updatedAt,
  ).changes === 1;
}

export function triggerEventRunId(db: Db, key: TriggerEventKey): number | null {
  return db.get<{ id: number }>(
    `SELECT r.id FROM trigger_event_runs r JOIN triggers t ON t.id = r.trigger_id
      WHERE t.pm_id = ? AND r.trigger_id = ? AND r.revision = ? AND r.kind = ? AND r.source_id = ?`,
    key.pmId, key.triggerId, key.revision, key.kind, key.sourceId,
  )?.id ?? null;
}

export function recentTriggerEventRuns(db: Db, triggerId: TriggerId, now: number, limit = TRIGGER_SHOW_RUNS_MAX): TriggerEventRun[] {
  return db.all<Pick<TriggerEventRun, "id" | "pmId" | "revision" | "kind" | "sourceId" | "status" | "firedAt"> & { detail: string }>(
    `SELECT r.id, t.pm_id AS pmId, r.revision, r.kind, r.source_id AS sourceId, r.status, r.fired_at AS firedAt, r.detail
       FROM trigger_event_runs r JOIN triggers t ON t.id = r.trigger_id
      WHERE r.trigger_id = ? AND r.detail IS NOT NULL AND r.fired_at >= ? ORDER BY r.id DESC LIMIT ?`,
    triggerId, now - TRIGGERS_RETAIN_MS, Math.max(0, Math.min(limit, TRIGGER_EVENT_RUNS_MAX)),
  ).map(({ detail, ...row }) => ({ ...JSON.parse(detail), ...row, triggerId }));
}
