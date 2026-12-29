// Invariant: step attribution is a pure function of message order and resolveTurnProgressView is the sole owner of TurnProgress visibility and mode selection.
import { activeChecklistItemId, checklistActivityOf, checklistOf, type ChecklistItem, type Message } from "../shared/index.ts";

export interface ChecklistStepView {
  item: ChecklistItem;
  process: readonly Message[];
}

export interface TurnProgressModel {
  /** The newest checklist snapshot in display order (completed first, creation order within each group), or null when the turn has no checklist. */
  steps: readonly ChecklistStepView[] | null;
  unassigned: readonly Message[];
}

export interface TurnProgressInput {
  progress: TurnProgressModel;
  running: boolean;
  hasStatus: boolean;
  workedForMs: number | null;
  showDuration: boolean;
}

export type TurnProgressView =
  | { kind: "hidden" }
  | {
      kind: "running";
      steps: readonly ChecklistStepView[] | null;
      activeProcess: readonly Message[];
      hasStatus: boolean;
    }
  | { kind: "ended_summary"; workedForMs: number }
  | {
      kind: "ended_expandable";
      workedForMs: number;
      steps: readonly ChecklistStepView[] | null;
      unassigned: readonly Message[];
    };

export function resolveTurnProgressView({ progress, running, hasStatus, workedForMs, showDuration }: TurnProgressInput): TurnProgressView {
  const steps = progress.steps?.length ? progress.steps : null;
  if (running) {
    if (!steps && !hasStatus) return { kind: "hidden" };
    const activeProcess = steps ? steps.find((step) => step.item.status === "in_progress")?.process ?? [] : progress.unassigned;
    return { kind: "running", steps, activeProcess, hasStatus };
  }
  if (workedForMs === null) return { kind: "hidden" };
  if (steps || progress.unassigned.length) return { kind: "ended_expandable", workedForMs, steps, unassigned: progress.unassigned };
  return showDuration ? { kind: "ended_summary", workedForMs } : { kind: "hidden" };
}

const empty: TurnProgressModel = { steps: null, unassigned: [] };
const sameMessages = (a: readonly Message[], b: readonly Message[]) => a === b || (a.length === b.length && a.every((row, i) => row === b[i]));

function buildProgress(work: readonly Message[], checklists: readonly Message[], keepUnassigned: boolean): TurnProgressModel {
  const snapshots = checklists.flatMap((row) => {
    const items = checklistOf(row);
    return items === null ? [] : [{ id: row.id, items, activity: checklistActivityOf(row) }];
  });
  const items = snapshots.at(-1)?.items;
  if (!items?.length) return { steps: items ? [] : null, unassigned: work };

  const steps = items.map<{ item: ChecklistItem; process: Message[] }>((item) => ({ item, process: [] }));
  const byId = new Map(steps.map((step) => [step.item.id, step]));
  const starts = new Map<unknown, string[]>();
  const ends = new Map<unknown, string[]>();
  for (const { stepId, from, to } of snapshots.flatMap((snap) => snap.activity)) {
    starts.set(from, [...(starts.get(from) ?? []), stepId]);
    if (to !== null) ends.set(to, [...(ends.get(to) ?? []), stepId]);
  }
  const unlisted = new Set<string>();
  let listed: string | null = null;
  let cursor = 0;
  const unassigned: Message[] = [];
  let owner = keepUnassigned ? undefined : steps[0];
  const settleOwner = () => {
    const active = listed ?? steps.find((step) => unlisted.has(step.item.id))?.item.id;
    if (active !== undefined) owner = byId.get(active) ?? (keepUnassigned ? undefined : owner);
  };
  for (const row of work) {
    for (let snap = snapshots[cursor]; snap !== undefined && snap.id < row.id; snap = snapshots[++cursor]) {
      listed = activeChecklistItemId(snap.items);
      if (keepUnassigned && !snap.items.some((item) => item.id === owner?.item.id)) owner = undefined;
      for (const { stepId } of snap.activity) unlisted.delete(stepId);
      settleOwner();
    }
    const tool = row.meta?.["toolUseId"];
    if (starts.has(tool) || ends.has(tool)) {
      ends.get(tool)?.forEach((id) => unlisted.delete(id));
      starts.get(tool)?.forEach((id) => unlisted.add(id));
      settleOwner();
    }
    (owner?.process ?? unassigned).push(row);
  }
  const done = (step: ChecklistStepView) => step.item.status === "completed";
  return { steps: [...steps.filter(done), ...steps.filter((step) => !done(step))], unassigned };
}

/** Attribute activity by message order while keeping the latest statuses and titles. */
function progressReader(keepUnassigned: boolean) {
  const cache = new WeakMap<Message, { work: readonly Message[]; checklists: readonly Message[]; model: TurnProgressModel }>();
  return (work: readonly Message[], checklists: readonly Message[]): TurnProgressModel => {
    const anchor = work[0] ?? checklists[0];
    if (!anchor) return empty;
    const cached = cache.get(anchor);
    if (cached && sameMessages(cached.work, work) && sameMessages(cached.checklists, checklists)) return cached.model;
    const model = buildProgress(work, checklists, keepUnassigned);
    cache.set(anchor, { work, checklists, model });
    return model;
  };
}

export const turnProgress = progressReader(false);
export const desktopTurnProgress = progressReader(true);
