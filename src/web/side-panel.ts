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

export function workPanelOf({ route, open, tab, sideChatDraft }: WorkPanelInput): WorkPanelContent | null {
  if (route === null || route.view === "router" || route.view === "settings") return null;
  if (sideChatDraft) return { kind: "side_chat_draft", draft: sideChatDraft };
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

export function captureSideChatReturnTarget(
  current: WorkPanelContent | null,
  fallbackTab: Exclude<WorkPanelTab, "info">,
): WorkPanelReturnTarget {
  return current?.kind === "side_chat_draft" ? current.draft.returnTarget : current ?? { kind: "tab", tab: fallbackTab };
}

export function resolveSideChatExit({ returnTarget, conversation, fallbackTab, closingWorkerId, hasWorker }: {
  returnTarget: WorkPanelReturnTarget | null;
  conversation: Extract<ScopedRoute, { view: "conversation" }>;
  fallbackTab: Exclude<WorkPanelTab, "info">;
  closingWorkerId?: ConversationId | null;
  hasWorker?: (id: ConversationId) => boolean;
}): ResolvedSideChatExit {
  const device = conversation.device === undefined ? {} : { device: conversation.device };
  if (returnTarget?.kind === "worker" && returnTarget.workerId !== closingWorkerId && hasWorker?.(returnTarget.workerId)) {
    return { route: { view: "worker", id: returnTarget.workerId, ...device }, keepPanelOpen: true };
  }
  if (returnTarget?.kind === "info") {
    const page = returnTarget.page === null ? {} : { page: returnTarget.page };
    return { route: { view: "profile", pmId: returnTarget.pmId, ...page, ...device }, keepPanelOpen: true };
  }
  return { route: conversation, tab: returnTarget?.kind === "tab" ? returnTarget.tab : fallbackTab, keepPanelOpen: true };
}
