import { askOf, type ConversationId, type PmId, type StateSnapshot } from "../shared/index.ts";
import type { DeviceKey } from "./devices.ts";
import type { ReadScope } from "./read-scope.ts";
import type { HubState } from "./state.ts";

function without<T>(items: T[], drop: (item: T) => boolean): T[] {
  return items.some(drop) ? items.filter((item) => !drop(item)) : items;
}

function omit<T>(record: Record<number, T>, drop: (id: number) => boolean): Record<number, T> {
  const ids = Object.keys(record);
  return ids.some((id) => drop(Number(id))) ? (Object.fromEntries(Object.entries(record).filter(([id]) => !drop(Number(id)))) as Record<number, T>) : record;
}

/** Removes everything this computer's state holds about one project, and keeps the reference of each part it does not touch. */
export function withoutPm(state: HubState, pmId: PmId): HubState {
  const samePm = (item: { pmId?: PmId | null }) => item.pmId === pmId;
  const owned = new Set(Object.values(state.conversations).filter((view) => view.conversation.pmId === pmId).map((view) => view.conversation.id));
  const inPm = (item: { conversationId: number | null }) => item.conversationId !== null && owned.has(item.conversationId);
  const messages = new Set([...owned].flatMap((id) => state.conversations[id]!.messages.map((message) => message.id)));
  const projects = new Set(state.projects.filter(samePm).map((project) => project.id));
  const ofPm = (id: number) => id === pmId;
  const ofConversation = (id: number) => owned.has(id);
  const items = without(state.router.items, samePm);
  return {
    ...state,
    pms: without(state.pms, (pm) => pm.id === pmId),
    projects: without(state.projects, samePm),
    folders: without(state.folders, (folder) => projects.has(folder.projectId)),
    conversations: omit(state.conversations, ofConversation),
    sessions: without(state.sessions, (session) => samePm(session) || inPm(session)),
    triggers: without(state.triggers, samePm),
    router: items === state.router.items ? state.router : { ...state.router, items },
    activeTaskGraphs: without(state.activeTaskGraphs, samePm),
    pending: without(state.pending, inPm),
    ...(state.pendingAppCards ? { pendingAppCards: without([...state.pendingAppCards], inPm) } : {}),
    ...(state.pendingSandboxCards ? { pendingSandboxCards: without([...state.pendingSandboxCards], inPm) } : {}),
    personaRev: omit(state.personaRev, ofPm),
    pendingCardsRev: omit(state.pendingCardsRev, ofPm),
    ...(state.workRevision ? { workRevision: omit(state.workRevision, ofPm) } : {}),
    lookups: omit(state.lookups, ofConversation),
    older: omit(state.older, ofConversation),
    ...(state.olderLoaded ? { olderLoaded: omit(state.olderLoaded, ofConversation) } : {}),
    retry: omit(state.retry, (id) => messages.has(id)),
  };
}

/** Projects a complete snapshot no longer lists, or lists as a different project under the same number. */
export function replacedPmIds(state: HubState, snapshot: StateSnapshot): PmId[] {
  const next = new Map(snapshot.pms.map((pm) => [pm.id, pm.createdAt]));
  return state.pms.filter((pm) => next.get(pm.id) !== pm.createdAt).map((pm) => pm.id);
}

/** What ended while its events were missed. A snapshot lists only some conversations, so just those it marks as cleaned up count. */
export function scopesEndedBy(snapshot: StateSnapshot, state: HubState, device: DeviceKey): ReadScope[] {
  const pmIds = replacedPmIds(state, snapshot);
  const cleaned = snapshot.conversations.filter(({ conversation: { id, purgedAt } }) => {
    const known = state.conversations[id]?.conversation;
    return purgedAt !== undefined && known !== undefined && known.purgedAt === undefined && !pmIds.some((pmId) => pmId === known.pmId);
  });
  return [...pmIds.map((pmId) => projectScopeOf(state, device, pmId)), ...cleaned.map(({ conversation }) => conversationScopeOf(state, device, conversation.id))];
}

const askCards = (view: HubState["conversations"][number] | undefined) =>
  (view?.messages ?? []).filter((message) => askOf(message) !== null).map((message) => `ask:${message.id}`);

export function conversationScopeOf(state: HubState, device: DeviceKey, conversationId: ConversationId): ReadScope {
  const view = state.conversations[conversationId];
  return { kind: "conversation", device, pmId: view?.conversation.pmId ?? null, conversationId, cards: askCards(view) };
}

export function projectScopeOf(state: HubState, device: DeviceKey, pmId: PmId): ReadScope {
  const views = Object.values(state.conversations).filter((view) => view.conversation.pmId === pmId);
  const graphs = state.activeTaskGraphs.filter((graph) => graph.pmId === pmId);
  return {
    kind: "project",
    device,
    pmId,
    projectIds: state.projects.filter((project) => project.pmId === pmId).map((project) => project.id),
    conversationIds: views.map((view) => view.conversation.id),
    cards: [
      ...views.flatMap(askCards),
      ...state.router.items.flatMap((item) => {
        if (item.pmId !== pmId || item.kind !== "decision") return [];
        return item.askMessageId === null ? `item:${item.id}` : `ask:${item.askMessageId}`;
      }),
      ...graphs.map((graph) => `gate:${graph.id}`),
      ...graphs.flatMap((graph) => graph.nodes.flatMap(({ gateAskMessageId }) => (gateAskMessageId === null ? [] : [`ask:${gateAskMessageId}`]))),
    ],
  };
}
