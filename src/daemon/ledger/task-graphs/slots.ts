import type { TaskGraphId, TaskNode, TaskNodeKey, WorkerId } from "../../../shared/domain.ts";
import { CODE_TRIGGER_PREFIX, type Db } from "../../store/index.ts";
import { CHECKLIST_REMINDER_SQL } from "../checklist-reminders.ts";
import { graphResourceSchema, protectsSlots, recoveringResources, slotQueuePaused } from "../workers/resource-readiness.ts";

export type SlotHolder = SlotQueue["holder"];

export type SlotQueue = NonNullable<TaskNode["slotQueue"]>;

export type SlotAdmission = { kind: "admitted" } | ({ kind: "queued"; slot: string } & SlotQueue)
  | { kind: "paused"; slot: string; position: number; holder: null };

interface SlotStepRow {
  project_id: number;
  step_id: number;
  graph_id: TaskGraphId;
  node_key: TaskNodeKey;
  active_worker_id: WorkerId | null;
}

/**
 * The one definition of a step `n` holding its slot, whatever its own status says: it runs, or its active Worker has a
 * running turn, background commands, or work it will start without anyone resuming it (a worktree still being created,
 * or input queued, delivered, or being processed). A Worker waiting for sandbox approval holds nothing until approved.
 * Ended graphs leave no step running and no Worker attached.
 */
export const HOLDS_SLOT_SQL =
  "(n.status = 'running' OR (n.active_worker_id IS NOT NULL AND (" +
  "EXISTS (SELECT 1 FROM agent_sessions a WHERE a.worker_id = n.active_worker_id AND (" +
  "EXISTS (SELECT 1 FROM session_background_tasks b WHERE b.session_id = a.id) OR EXISTS (SELECT 1 FROM turns t WHERE t.session_id = a.id AND t.status = 'running'))) " +
  "OR EXISTS (SELECT 1 FROM workers w WHERE w.id = n.active_worker_id AND w.status = 'open' " +
  "AND NOT EXISTS (SELECT 1 FROM worker_sandbox_approvals x WHERE x.worker_id = w.id AND x.status = 'pending') " +
  "AND ((w.workspace = 'worktree' AND w.base_commit IS NULL) OR EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = w.worker_conversation_id " +
  `AND m.status IN ('queued', 'delivered', 'processing') AND NOT ${CHECKLIST_REMINDER_SQL}))))))`;

export const SLOT_ADMIT_TRIGGER = `${CODE_TRIGGER_PREFIX}task_graph_step_slots_admit`;

// A queued step of an archived PM keeps its row for unarchive but takes no place in line.
const LIVE_PM_SQL = "NOT EXISTS (SELECT 1 FROM pm_archives a WHERE a.pm_id = g.pm_id)";
const WAITING = `FROM task_graph_step_slots s JOIN task_graph_steps n ON n.id=s.step_id JOIN task_graphs g ON g.id=n.graph_id
  WHERE s.queued_at IS NOT NULL AND n.status='pending' AND g.status='active' AND ${LIVE_PM_SQL}`;
const firstWaiter = (slot: string) => `(SELECT s.step_id ${WAITING} AND s.slot=${slot} ORDER BY s.queued_at,s.step_id LIMIT 1)`;
export const firstSlotWaiter = (db: Db, slot: string) =>
  db.get<{ id: number | null }>(`SELECT ${firstWaiter("?")} id`, slot)!.id;
const MAPPED = `FROM worker_resource_holds h JOIN worker_resource_steps o USING(worker_id)
  JOIN worker_executions x USING(worker_id,execution_id) JOIN worker_launch_guards l USING(worker_id)
  JOIN agent_sessions a ON a.id=x.session_id AND a.worker_id=x.worker_id AND a.generation=x.generation`;
const LIVE_EXECUTION = `x.phase='open' AND l.unavailable=0 AND x.registered-x.settled=(
  SELECT count(*) FROM worker_pending_launches WHERE execution_id=x.execution_id AND lost=0)`;
const OWN_EXECUTION = `${MAPPED} WHERE ${LIVE_EXECUTION}`;
const UNSCOPED = "EXISTS (SELECT 1 FROM worker_resource_coverage WHERE unscoped=1)";

function stepHolds(db: Db) {
  if (!graphResourceSchema(db)) return HOLDS_SLOT_SQL;
  return `${HOLDS_SLOT_SQL} AND NOT EXISTS (
    SELECT 1 FROM worker_resource_steps o JOIN worker_resource_requests r USING(worker_id)
    JOIN worker_executions x USING(worker_id) JOIN worker_launch_guards l USING(worker_id)
    WHERE o.step_id=n.id AND o.worker_id=n.active_worker_id AND r.slot=s.slot AND x.phase='sealed' AND l.unavailable=0)`;
}

export function installSlotAdmission(db: Db): void {
  const current = graphResourceSchema(db);
  const conflict = current ? `OR ${UNSCOPED} OR (
    (EXISTS (SELECT 1 FROM worker_resource_holds WHERE slot=mine.slot)
      OR (EXISTS(SELECT 1 FROM worker_resource_coverage) AND
          (NEW.active_worker_id IS NOT NULL OR ${firstWaiter("mine.slot")} != NEW.id)))
    AND NOT EXISTS (SELECT 1 ${OWN_EXECUTION} AND h.slot=mine.slot AND o.step_id=NEW.id AND h.worker_id=NEW.active_worker_id))` : "";
  db.exec(`DROP TRIGGER IF EXISTS ${SLOT_ADMIT_TRIGGER};
    CREATE TRIGGER ${SLOT_ADMIT_TRIGGER} BEFORE UPDATE OF status,active_worker_id ON task_graph_steps
    WHEN ((NEW.status='running' AND OLD.status!='running') OR
      (NEW.active_worker_id IS NOT NULL AND NEW.active_worker_id IS NOT OLD.active_worker_id
       AND (NEW.status='running'${current ? " OR EXISTS(SELECT 1 FROM worker_resource_coverage)" : ""})))
    AND EXISTS (SELECT 1 FROM task_graph_step_slots mine WHERE mine.step_id=NEW.id AND (
      EXISTS (SELECT 1 FROM task_graph_step_slots s JOIN task_graph_steps n ON n.id=s.step_id
        WHERE s.slot=mine.slot AND s.step_id!=mine.step_id AND ${stepHolds(db)}) ${conflict}))
    BEGIN SELECT RAISE(ABORT,'slot_held'); END;`);
  if (!current) return;
  const quarantine = CODE_TRIGGER_PREFIX + "slot_quarantine";
  db.exec(`DROP TRIGGER IF EXISTS ${quarantine};
    CREATE TRIGGER ${quarantine} BEFORE DELETE ON worker_resource_holds
    WHEN OLD.legacy_source IS NOT NULL AND EXISTS(SELECT 1 FROM worker_resource_coverage)
    BEGIN SELECT RAISE(ABORT,'slot_held'); END;`);
  for (const [event, step] of [["INSERT", "NEW.step_id"], ["UPDATE OF slot,step_id", "OLD.step_id,NEW.step_id"], ["DELETE", "OLD.step_id"]] as const) {
    const guard = CODE_TRIGGER_PREFIX + "slot_config_" + event.split(" ")[0];
    db.exec(`DROP TRIGGER IF EXISTS ${guard};
      CREATE TRIGGER ${guard} BEFORE ${event} ON task_graph_step_slots WHEN EXISTS (
        SELECT 1 FROM task_graph_steps WHERE id IN (${step}) AND (status='running' OR active_worker_id IS NOT NULL))
        AND EXISTS(SELECT 1 FROM worker_resource_coverage)
      BEGIN SELECT RAISE(ABORT,'slot_held'); END;`);
  }
  const name = CODE_TRIGGER_PREFIX + "worker_slot_admit";
  db.exec(`DROP TRIGGER IF EXISTS ${name};
    CREATE TRIGGER ${name} BEFORE INSERT ON worker_resource_holds WHEN NEW.worker_id IS NOT NULL AND (
      ${UNSCOPED} OR EXISTS (SELECT 1 FROM task_graph_step_slots s JOIN task_graph_steps n ON n.id=s.step_id
        WHERE s.slot=NEW.slot AND ${stepHolds(db)} AND NOT EXISTS (
          SELECT 1 FROM worker_resource_steps o WHERE o.worker_id=NEW.worker_id AND o.step_id=n.id AND n.active_worker_id=NEW.worker_id))
      OR NOT EXISTS (SELECT 1 FROM worker_resource_steps WHERE worker_id=NEW.worker_id AND step_id=${firstWaiter("NEW.slot")})
        AND ${firstWaiter("NEW.slot")} IS NOT NULL)
    BEGIN SELECT RAISE(ABORT,'slot_held'); END;`);
}

type HolderRow = SlotStepRow | "busy";
function holderOf(row: HolderRow, project?: number): SlotHolder {
  return row === "busy" || (project !== undefined && project !== row.project_id)
    ? { busy: true } : { graphId: row.graph_id, nodeKey: row.node_key, workerId: row.active_worker_id };
}

export function otherStepHolds(db: Db, slot: string, except?: number) {
  return db.get<SlotStepRow>(
    `SELECT g.project_id,s.step_id,n.graph_id,n.node_key,n.active_worker_id FROM task_graph_step_slots s
     JOIN task_graph_steps n ON n.id=s.step_id JOIN task_graphs g ON g.id=n.graph_id
     WHERE s.slot=? AND s.step_id IS NOT ? AND ${stepHolds(db)} ORDER BY s.step_id LIMIT 1`, slot, except ?? null);
}

function holderRowOf(db: Db, slot: string): HolderRow | undefined {
  const step = otherStepHolds(db, slot);
  if (!graphResourceSchema(db)) return step;
  if (db.get(`SELECT 1 WHERE ${UNSCOPED}`)) return "busy";
  if (!db.get("SELECT 1 FROM worker_resource_holds WHERE slot=?", slot)) return step;
  const mapped = db.get<SlotStepRow>(`SELECT g.project_id,o.step_id,n.graph_id,n.node_key,n.active_worker_id
    ${MAPPED}
    JOIN task_graph_steps n ON n.id=o.step_id AND n.active_worker_id=h.worker_id
    JOIN task_graphs g ON g.id=n.graph_id JOIN task_graph_step_slots s ON s.step_id=n.id AND s.slot=h.slot
    WHERE h.slot=? AND ${LIVE_EXECUTION}`, slot);
  return mapped && (!step || step.step_id === mapped.step_id) ? mapped : "busy";
}

export function slotHolderOf(db: Db, slot: string): SlotHolder | null {
  const row = holderRowOf(db, slot);
  return row === undefined ? null : holderOf(row);
}

export function slotWaitersOf(db: Db, slot: string): SlotStepRow[] {
  return db.all<SlotStepRow>(`SELECT g.project_id,s.step_id,n.graph_id,n.node_key,n.active_worker_id
    ${WAITING} AND s.slot=? ORDER BY s.queued_at,s.step_id`, slot);
}

function admissionHolderOf(db: Db, slot: string, stepId: number): HolderRow | undefined {
  const holder = holderRowOf(db, slot);
  if (holder === "busy" || holder?.step_id !== stepId) return holder;
  // Approving a queued brief can make this step a holder before its running transition.
  return otherStepHolds(db, slot, stepId) ?? holder;
}

export function slotConflictOf(db: Db, stepId: number, workerId?: number): { slot: string; holder: SlotHolder } | null {
  const slot = stepSlotOf(db, stepId);
  if (!slot) return null;
  const row = admissionHolderOf(db, slot, stepId);
  if (row === "busy" && workerId && protectsSlots(db) && !otherStepHolds(db, slot, stepId) &&
    db.get(`SELECT 1 ${OWN_EXECUTION} AND o.step_id=? AND h.worker_id=? AND h.slot=? AND NOT ${UNSCOPED}`, stepId, workerId, slot)) return null;
  if (row === undefined || (row !== "busy" && row.step_id === stepId && row.active_worker_id === workerId)) return null;
  const project = db.get<{ project_id: number }>("SELECT project_id FROM task_graphs g JOIN task_graph_steps n ON n.graph_id=g.id WHERE n.id=?", stepId);
  return { slot, holder: holderOf(row, project?.project_id) };
}

export const stepSlotOf = (db: Db, stepId: number): string | null =>
  db.get<{ slot: string }>("SELECT slot FROM task_graph_step_slots WHERE step_id = ?", stepId)?.slot ?? null;

export function writeStepSlot(db: Db, stepId: number, slot: string | null): void {
  if (slot === null) {
    db.run("DELETE FROM task_graph_step_slots WHERE step_id = ?", stepId);
    return;
  }
  db.run(
    `INSERT INTO task_graph_step_slots (step_id, slot) VALUES (?, ?)
       ON CONFLICT(step_id) DO UPDATE SET slot = excluded.slot,
         queued_at = CASE WHEN task_graph_step_slots.slot = excluded.slot THEN task_graph_step_slots.queued_at END`,
    stepId,
    slot,
  );
}

function admissionOf(db: Db, step: { id: number; project_id: number }, slot: string): SlotAdmission {
  const holder = admissionHolderOf(db, slot, step.id);
  if (!protectsSlots(db) && holder !== "busy" && holder?.step_id === step.id) return { kind: "admitted" };
  const waiters = slotWaitersOf(db, slot);
  const index = waiters.findIndex((w) => w.step_id === step.id);
  const ahead = index === -1 ? waiters.length : index;
  // A free queue can outlive the observer. Leave fresh, uncontended requests to normal dispatch validation.
  if (holder === undefined && (recoveringResources(db) || (waiters.length > 0 && slotQueuePaused(db)))) {
    return { kind: "paused", slot, position: ahead + 1, holder: null };
  }
  if (holder === undefined && ahead === 0) return { kind: "admitted" };
  // A free slot with older waiters is drained in the next write, so the oldest waiter stands in as the holder.
  return { kind: "queued", slot, position: ahead + 1, holder: holderOf(holder ?? waiters[0]!, step.project_id) };
}

/**
 * The single admission boundary for automatic dispatch, `worker start --node`, retries, and takeovers.
 * A paused queue keeps its order without reporting a holder for an unoccupied slot.
 */
export function admitStep(db: Db, graphId: TaskGraphId, nodeKey: TaskNodeKey): SlotAdmission {
  const row = db.get<{ id: number; project_id: number; slot: string | null }>(
    `SELECT n.id, g.project_id, s.slot FROM task_graph_steps n JOIN task_graphs g ON g.id=n.graph_id LEFT JOIN task_graph_step_slots s ON s.step_id = n.id
      WHERE n.graph_id = ? AND n.node_key = ?`,
    graphId,
    nodeKey,
  );
  if (row === undefined || row.slot === null) return { kind: "admitted" };
  return admissionOf(db, row, row.slot);
}

/** Precondition: the step is `pending` and ready. Keeps its place when it was already queued. */
export function queueStep(db: Db, stepId: number, t: number): void {
  db.run("UPDATE task_graph_step_slots SET queued_at = ? WHERE step_id = ? AND queued_at IS NULL", t, stepId);
}

/** A step whose upstream reopened is no longer ready, so it gives up its place. */
export function unqueueSteps(db: Db, stepIds: readonly number[]): void {
  if (stepIds.length === 0) return;
  db.run(
    "UPDATE task_graph_step_slots SET queued_at = NULL WHERE queued_at IS NOT NULL AND step_id IN (SELECT value FROM json_each(?))",
    JSON.stringify(stepIds),
  );
}

export interface StepSlotView {
  slot: string;
  queue?: SlotQueue;
}

/** Postcondition: one entry per step that names a slot; `queue` is set only while the step waits for it. */
export function slotViewsOf(db: Db, stepIds: readonly number[]): ReadonlyMap<number, StepSlotView> {
  if (stepIds.length === 0) return new Map();
  const rows = db.all<{ step_id: number; slot: string; queued: number; project_id: number }>(
    `SELECT g.project_id,s.step_id, s.slot, s.queued_at IS NOT NULL AND n.status = 'pending' AS queued
       FROM task_graph_step_slots s JOIN task_graph_steps n ON n.id = s.step_id JOIN task_graphs g ON g.id=n.graph_id
      WHERE s.step_id IN (SELECT value FROM json_each(?))`,
    JSON.stringify(stepIds),
  );
  const views = new Map<number, StepSlotView>();
  const queues = new Map<string, { holder: HolderRow | undefined; waiters: SlotStepRow[] }>();
  for (const row of rows) {
    if (row.queued !== 1) {
      views.set(row.step_id, { slot: row.slot });
      continue;
    }
    let queue = queues.get(row.slot);
    if (queue === undefined) {
      queue = { holder: holderRowOf(db, row.slot), waiters: slotWaitersOf(db, row.slot) };
      queues.set(row.slot, queue);
    }
    const index = queue.waiters.findIndex((w) => w.step_id === row.step_id);
    const shown = queue.holder ?? (index > 0 && !slotQueuePaused(db) ? queue.waiters[0] : undefined);
    views.set(row.step_id, index === -1 || shown === undefined
      ? { slot: row.slot }
      : { slot: row.slot, queue: { position: index + 1, holder: holderOf(shown, row.project_id) } });
  }
  return views;
}

/** Postcondition: the slots that have a waiting step and no holder; empty on the common path with one index probe. */
export function freeSlotsWithWaiters(db: Db): string[] {
  if (slotQueuePaused(db)) return [];
  const slots = db.all<{ slot: string }>("SELECT DISTINCT slot FROM task_graph_step_slots WHERE queued_at IS NOT NULL ORDER BY slot");
  return slots.map((s) => s.slot).filter((slot) => holderRowOf(db, slot) === undefined && firstSlotWaiter(db, slot) !== null);
}
