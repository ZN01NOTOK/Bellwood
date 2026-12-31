import type { TaskGraph } from "../../../../shared/index.ts";
import type { GroupMember, WorkPage } from "../../../../shared/task-groups.ts";
import { cleanWorkerTitle } from "../../../format.ts";
import type { WorkerEntry } from "../../../selectors.ts";
import type { WorkAnchor } from "../../../work-visit.ts";
import { workItemsOf } from "../../../work-overview-model.ts";
import type { WorkItem } from "../../../work-overview-model.ts";
import { activeFact, endedFact, groupFact, workerName } from "./work-rows.ts";
import type { ActiveFact, RowFact } from "./work-rows.ts";

export interface MemberLine<Fact extends RowFact = RowFact> {
  readonly key: string;
  readonly workerId: number;
  readonly conversationId: number;
  readonly name: string;
  readonly fact: Fact;
}

const membersIn = (pages: readonly WorkPage[]): GroupMember[] => pages.flatMap((page) => (page.kind === "members" ? page.items : []));

const lineOf = <Fact extends RowFact>({ workerId, conversationId, title }: Pick<GroupMember, "workerId" | "conversationId" | "title">, fact: Fact): MemberLine<Fact> =>
  ({ key: `worker:${workerId}`, workerId, conversationId, name: workerName(workerId, title), fact });

/**
 * Everybody in the group who has not finished, in one order: by kind of work, then by number. Those that the read did not
 * reach come from the live list of the project, which is never cut into pages.
 */
export function activeLines(active: readonly WorkPage[], history: readonly WorkPage[], workers: readonly WorkerEntry[], groupId: number): MemberLine<ActiveFact>[] {
  const read = membersIn(active);
  const live = new Map(workers.map((worker) => [worker.workerId, worker]));
  const known = new Set([...read, ...membersIn(history)].map(({ workerId }) => workerId));
  const lines = read.map((member) => lineOf(member, activeFact(member, live.get(member.workerId))));
  for (const worker of workers) {
    const { workerId, conversationId, title } = worker;
    if (workerId === undefined || worker.ended || worker.taskGroup?.id !== groupId || known.has(workerId)) continue;
    lines.push(lineOf({ workerId, conversationId, title }, activeFact(null, worker)));
  }
  return lines.toSorted((a, b) => a.fact.rank - b.fact.rank || a.workerId - b.workerId);
}

export const historyLines = (history: readonly WorkPage[], today: number): MemberLine[] =>
  membersIn(history).map((member) => lineOf(member, endedFact(member, today)));

// Always the same list, which is what the shared order is kept under.
const NO_GRAPHS: readonly TaskGraph[] = [];

/** Nobody is in the group now, so its row shows the icon of a group and no state. */
interface IdleFact { readonly state?: undefined; readonly end: string }

export type HomeLine =
  | { readonly kind: "group"; readonly key: string; readonly groupId: number; readonly name: string; readonly fact: RowFact | IdleFact }
  | { readonly kind: "worker"; readonly key: string; readonly conversationId: number; readonly name: string; readonly fact: ActiveFact };

const singleLine = (worker: WorkerEntry): HomeLine => ({
  kind: "worker", key: `conversation:${worker.conversationId}`, conversationId: worker.conversationId,
  name: worker.workerId === undefined ? cleanWorkerTitle(worker.title) : workerName(worker.workerId, worker.title), fact: activeFact(null, worker),
});

function homeLinesOf(item: WorkItem, completedOnly: boolean): HomeLine[] {
  if (item.kind === "graph") return [];
  if (item.kind === "worker") return [singleLine(item.worker)];
  const { groupId, name, workers, status } = item;
  // An old label has no page of its own, so its Workers are listed one by one.
  if (completedOnly || groupId === undefined) return workers.map(singleLine);
  return [{ kind: "group", key: `group:${groupId}`, groupId, name: `${name} G${groupId}`, fact: groupFact(workers, status) }];
}

/** What runs in the project, one row for each task group and for each Worker outside of one, in the order that Work has everywhere. */
export function homeLines(workers: readonly WorkerEntry[], completedOnly = false, idle: readonly WorkPage[] = [], held?: WorkAnchor["heldGroup"]): HomeLine[] {
  const lines = workItemsOf(NO_GRAPHS, workers).flatMap(item => homeLinesOf(item, completedOnly));
  const seen = new Set(lines.map(line => line.key));
  const add = ({ id, name }: { id: number; name: string }, index = lines.length) => {
    const key = `group:${id}`;
    if (seen.has(key)) return;
    seen.add(key);
    lines.splice(index, 0, { kind: "group", key, groupId: id, name: `${name} G${id}`, fact: { end: "0 active" } });
  };
  if (held) add(held, held.index);
  for (const page of idle) {
    if (page.kind === "groups") for (const group of page.items) add(group);
  }
  return lines;
}
