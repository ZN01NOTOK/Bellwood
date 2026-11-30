import type { ConversationId, PmId } from "../shared/index.ts";
import type { InfoPage } from "./info-rows.ts";
import type { Route, ScopedRoute } from "./route.ts";
import type { WorkPanelTab } from "./work-panel-model.ts";

// Invariant: on desktop, Worker and Info live in the route while Active/Completed live in panel open state + remembered tab,
// and uncreated side-chat drafts live in scoped client-only state with an explicit return target.

export type WorkPanelReturnTarget =
  | { kind: "worker"; workerId: ConversationId }
  | { kind: "tab"; tab: Exclude<WorkPanelTab, "info"> }
  | { kind: "info"; pmId: PmId; page: InfoPage | null };

export interface SideChatDraftView {
  readonly deviceKey: string;
  readonly pmId: PmId;
  readonly pmConversationId: ConversationId;
  readonly returnTarget: WorkPanelReturnTarget;
}

export type WorkPanelContent =
  | { kind: "tab"; tab: Exclude<WorkPanelTab, "info"> }
  | { kind: "info"; pmId: PmId; page: InfoPage | null }
  | { kind: "worker"; workerId: ConversationId }
  | { kind: "side_chat_draft"; draft: SideChatDraftView };

export interface WorkPanelInput {
  route: Route | null;
  /** The user has the panel open on the conversation route; the toggle and the auto-open rule set it. */
  open: boolean;
  /** Last Active or Completed tab the user picked, persisted per browser. */
  tab: Exclude<WorkPanelTab, "info">;
  /** Scoped client-only uncreated side-chat draft for the currently active PM, when open. */
  sideChatDraft?: SideChatDraftView | null;
}

export function workPanelOf({ route, open, tab }: WorkPanelInput): WorkPanelContent | null {
  if (route === null || route.view === "router" || route.view === "settings") return null;
  if (route.view === "worker") return { kind: "worker", workerId: route.id };
  if (route.view === "profile") return { kind: "info", pmId: route.pmId, page: route.page ?? null };
  return open ? { kind: "tab", tab } : null;
}

export interface WorkPanelExits {
  close: ScopedRoute;
  /** Where the back arrow goes, or null when the header shows tabs instead. */
  back: ScopedRoute | null;
}

export interface ResolvedSideChatExit {
  readonly route: ScopedRoute;
  readonly tab?: Exclude<WorkPanelTab, "info">;
  readonly keepPanelOpen: boolean;
}

export function workPanelExitsOf(
  content: WorkPanelContent,
  conversation: Extract<ScopedRoute, { view: "conversation" }>,
): WorkPanelExits {
  const onDevice = conversation.device === undefined ? {} : { device: conversation.device };
  if (content.kind === "worker" || content.kind === "side_chat_draft") {
    return { close: conversation, back: conversation };
  }
  if (content.kind === "info" && content.page !== null) {
    return { close: conversation, back: { view: "profile", pmId: content.pmId, ...onDevice } };
  }
  return { close: conversation, back: null };
}

/**
 * Precondition: current is the active WorkPanelContent before opening a side chat (or null if closed), and fallbackTab is the remembered list tab.
 * Postcondition: captures a non-closed WorkPanelReturnTarget so exiting side chat restores the prior Worker detail, Info page, or list tab instead of collapsing WorkPanel.
 */
export function captureSideChatReturnTarget(
  _current: WorkPanelContent | null,
  _fallbackTab: Exclude<WorkPanelTab, "info">,
): WorkPanelReturnTarget {
  throw new Error("Not implemented");
}

/**
 * Precondition: returnTarget was captured on entry (or null if opened directly); conversation is the owning PM conversation route.
 * Postcondition: resolves the destination route with keepPanelOpen = true, restoring the prior Worker when still present and not the closing conversation, Info page, or remembered list tab.
 */
export function resolveSideChatExit(_input: {
  returnTarget: WorkPanelReturnTarget | null;
  conversation: Extract<ScopedRoute, { view: "conversation" }>;
  fallbackTab: Exclude<WorkPanelTab, "info">;
  closingWorkerId?: ConversationId | null;
  hasWorker?: (id: ConversationId) => boolean;
}): ResolvedSideChatExit {
  throw new Error("Not implemented");
}
