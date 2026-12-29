import type { TaskGraphId, TaskNodeKey } from "../shared/index.ts";
import type { HistoryItem, IdleGroupChange } from "../shared/task-groups.ts";
import { createContext, useContext } from "react";

export type WorkTarget =
  | { view: "overview" }
  | { view: "graph"; item: Extract<HistoryItem, { kind: "graph" }> }
  | { view: "running"; graphId: TaskGraphId; title: string }
  | { view: "step"; graphId: TaskGraphId; title: string; nodeKey: TaskNodeKey }
  | { view: "history"; search?: string }
  | { view: "group" | "activity"; groupId: number }
  | { view: "reports"; groupId: number; workerId: number }
  | { view: "original"; groupId: number; messageId: number; workerId: number };

export interface WorkAnchor {
  key: string;
  openGroup?: string;
  index?: number;
  groupOpenAt?: number;
  heldGroup?: IdleGroupChange & { index: number };
  control: string;
  /** How far below the top of the view the row is while the view rests. */
  offset: number;
  /** Where the end of the list was, when the view stood past it in a bounce. */
  end?: number;
  next?: string;
  prev?: string;
  /** The row was pressed while the list stood at its very top, so rows that came above it since may show. */
  atTop?: boolean;
}

export function heldGroupAt(anchor: WorkAnchor | undefined, revision: number | undefined, pageRevision = 0) {
  const held = anchor?.heldGroup;
  return held && revision !== undefined && held.revision >= Math.max(revision, pageRevision) ? held : undefined;
}

export class WorkVisit {
  target: WorkTarget;
  from?: string;
  constructor(target: WorkTarget, from?: string) {
    this.target = target;
    this.from = from;
  }
  reset() {
    this.target = { view: "overview" };
    delete this.from;
    delete this.anchor;
    delete this.expanded;
    delete this.focusAction;
    delete this.original;
  }
  search(text: string) {
    this.target = { view: "history", search: text };
    delete this.anchor;
    delete this.expanded;
  }
  observeRows(visibleRow: (key: string) => WorkAnchor | undefined) {
    this.visibleRow = visibleRow;
    return () => { delete this.visibleRow; };
  }
  remember(anchor?: WorkAnchor) {
    const held = this.anchor?.heldGroup;
    this.anchor = held && anchor && anchor.key === this.anchor?.key ? { ...anchor, heldGroup: held } : anchor;
  }
  rememberOriginal(pageParams?: readonly unknown[]) {
    const cursor = pageParams?.[0];
    if (pageParams?.length) this.original = { cursor: typeof cursor === "string" ? cursor : null, count: pageParams.length };
    else delete this.original;
  }
  focus(action?: "menu" | "activity" | "reports") {
    if (this.anchor && action) this.anchor.control = "";
    this.focusAction = action;
  }
  expand(key?: string) { this.expanded = key; }
  anchor?: WorkAnchor;
  visibleRow?: (key: string) => WorkAnchor | undefined;
  original?: { cursor: string | null; count: number };
  expanded?: string;
  focusAction?: "menu" | "activity" | "reports";
}
export interface WorkAccess {
  /** The computer only offers the cursor-based completed feed. */
  completedOnly?: boolean;
  hasOpenGroups?: boolean;
  idleRevision?: number;
  visit: WorkVisit;
  pageId: string;
  pmId: number;
  pmConversationId: number;
  revision: string;
  /** The computer can be asked now. Rows read earlier stay readable without it. */
  online: boolean;
  /** The server refused this project's work, so nothing of it may be shown. */
  denied: boolean;
  nameGroup?: (name: string) => void;
  reveal?: () => void;
  visible: boolean;
  open: (target: WorkTarget) => void;
  back: () => void;
  reset: () => void;
  revoke: (status: number) => void;
}
export const WorkContext = createContext<WorkAccess | null>(null);
export const useWorkAccess = () => useContext(WorkContext);
