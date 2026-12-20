import { createContext, useContext } from "react";

export type WorkTarget =
  | { view: "overview" }
  | { view: "history"; search?: string }
  | { view: "group" | "activity"; groupId: number }
  | { view: "reports"; groupId: number; workerId: number }
  | { view: "original"; groupId: number; messageId: number; workerId: number };

export interface WorkAnchor {
  key: string;
  control: string;
  offset: number;
  next?: string;
  prev?: string;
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
  }
  search(text: string) {
    this.target = { view: "history", search: text };
    delete this.anchor;
    delete this.expanded;
  }
  remember(anchor?: WorkAnchor) { this.anchor = anchor; }
  focus(action?: "menu" | "activity" | "reports") {
    if (this.anchor && action) this.anchor.control = "";
    this.focusAction = action;
  }
  expand(key?: string) { this.expanded = key; }
  anchor?: WorkAnchor;
  expanded?: string;
  focusAction?: "menu" | "activity" | "reports";
}
export interface WorkAccess {
  visit: WorkVisit;
  pageId: string;
  pmId: number;
  pmConversationId: number;
  revision: string;
  online: boolean;
  reveal?: () => void;
  visible: boolean;
  open: (target: WorkTarget) => void;
  back: () => void;
  reset: () => void;
  revoke: (status: number) => void;
}
export const WorkContext = createContext<WorkAccess | null>(null);
export const useWorkAccess = () => useContext(WorkContext);
