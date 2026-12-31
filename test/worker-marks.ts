import type { SqliteLedger } from "../src/daemon/ledger/index.ts";
import type { WorkPage } from "../src/shared/task-groups.ts";

// Loaded at run time, since the type check of this folder has no DOM.
export const web = (path: string) => import(new URL(`../src/web/${path}`, import.meta.url).href);
const { workerLineOf } = await web("next/chat/messages/worker-line.ts");
const { headerStateOf } = await web("next/workbench/worker/subject.ts");
const { overFact } = await web("next/workbench/work/work-rows.ts");
const { workerOutcomesOf } = await web("selectors.ts");
const { applyChange, initialState, reducer } = await web("state.ts");
const { workerNowOf } = await web("worker-now.ts");

type Source = Pick<SqliteLedger, "snapshot" | "taskGroupPage">;

/** The mark on the tab of a page that stays open while something happens. */
export function liveMark(ledger: Pick<SqliteLedger, "snapshot" | "onChange">, workerId: number, act: () => unknown): string {
  const snapshot = ledger.snapshot();
  const id = snapshot.conversations.find((row) => row.workerId === workerId)!.conversation.id;
  let state = reducer(initialState, { type: "loaded", snapshot });
  const stop = ledger.onChange((change) => { state = applyChange(state, change); });
  act();
  stop();
  return headerStateOf(workerNowOf(state, id));
}

/** The mark of one Worker in the chat, on its tab and in the list of its project, each from what this ledger sends to the page. */
export function workerMarks(ledger: Source, pmId: number, workerId: number, { reload = false, now = 0 } = {}): Record<string, string> {
  const snapshot = ledger.snapshot();
  // After a reload the last messages of a busy project no longer hold the report.
  if (reload) for (const row of snapshot.conversations) if (row.conversation.kind === "pm") Object.assign(row, { messages: [], hasMore: true });
  const state = reducer(initialState, { type: "loaded", snapshot });
  const id = snapshot.conversations.find((row) => row.workerId === workerId)!.conversation.id;
  const page = ledger.taskGroupPage(pmId, { window: "workers", search: `#${workerId}` }) as WorkPage;
  const record = page.kind === "workers" ? page.items.find((item) => item.workerId === workerId) : undefined;
  const is = workerNowOf(state, id);
  const said = workerOutcomesOf(state, id).at(-1);
  return {
    // Without a report on the page there is no row in the chat.
    ...(said && !reload ? { chat: workerLineOf(said.line, said.at, is, now).state } : {}),
    tab: headerStateOf(is),
    // Workers of a task graph are listed by their step.
    ...(record ? { list: overFact(record, "").state } : {}),
  };
}
