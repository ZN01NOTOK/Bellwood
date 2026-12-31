import type { ConversationId, ConversationSnapshot, Pm, PmId, StateSnapshot } from "../shared/index.ts";
import type { DeviceKey } from "./devices.ts";
import { UNLISTED_CONVERSATIONS_MAX } from "./limits.ts";
import type { ReadScope } from "./read-scope.ts";
import type { HubState, PendingMessage } from "./state.ts";
import { waitingWithoutConversation, waitingWithoutPm } from "./waiting-state.ts";

function without<T>(items: T[], drop: (item: T) => boolean): T[] {
  return items.some(drop) ? items.filter((item) => !drop(item)) : items;
}

function omit<T>(record: Record<number, T>, drop: (id: number) => boolean): Record<number, T> {
  const ids = Object.keys(record);
  return ids.some((id) => drop(Number(id))) ? (Object.fromEntries(Object.entries(record).filter(([id]) => !drop(Number(id)))) as Record<number, T>) : record;
}

/** Whose conversation it is, also while no snapshot lists it. undefined: not known on this computer. */
export function conversationPmOf(state: HubState, id: ConversationId): PmId | null | undefined {
  const view = state.conversations[id];
  return view === undefined ? state.unlisted?.[id] : view.conversation.pmId;
}

/** Conversations a bounded snapshot leaves out are still there, so what is written in them stays and keeps its owner. */
export function unlistedBy(snapshot: StateSnapshot, state: HubState): Record<ConversationId, PmId | null> {
  const left = { ...state.unlisted };
  for (const { conversation } of Object.values(state.conversations)) if (conversation.purgedAt === undefined) left[conversation.id] = conversation.pmId;
  for (const { conversation } of snapshot.conversations) delete left[conversation.id];
  // Numeric keys are in ascending order, so this keeps the newest conversations.
  return Object.fromEntries(Object.entries(left).slice(-UNLISTED_CONVERSATIONS_MAX)) as Record<ConversationId, PmId | null>;
}

const conversationIdsOf = (state: HubState, pmId: PmId): ConversationId[] =>
  [...new Set([...Object.keys(state.conversations), ...Object.keys(state.unlisted ?? {})].map(Number))].filter((id) => conversationPmOf(state, id) === pmId);

/** Empties a conversation that was cleaned up, whether or not this state lists it. The result of its Worker can change with it. */
export function withoutConversation(state: HubState, id: ConversationId, purgedAt: number, endState?: ConversationSnapshot["endState"]): HubState {
  const view = state.conversations[id];
  const same = (other: number) => other === id;
  return {
    ...state,
    ...(view ? { conversations: { ...state.conversations, [id]: { ...view, conversation: { ...view.conversation, purgedAt }, messages: [], hasMore: false, turns: undefined, ...(endState ? { endState } : {}) } } } : {}),
    ...(state.unlisted ? { unlisted: omit(state.unlisted, same) } : {}),
    pending: without(state.pending, (message) => same(message.conversationId)),
    waiting: waitingWithoutConversation(state.waiting, id),
    older: omit(state.older, same),
  };
}

/** Listed as cleaned up, which this state does not know yet. It may not list the conversation, or never have seen it. */
const newlyCleanedUp = (state: HubState, listed: readonly ConversationSnapshot[]) =>
  listed.filter(({ conversation: { id, purgedAt } }) => purgedAt !== undefined && state.conversations[id]?.conversation.purgedAt === undefined);

export function withoutCleanedUp(state: HubState, listed: readonly ConversationSnapshot[]): HubState {
  return newlyCleanedUp(state, listed).reduce((next, { conversation: { id, purgedAt }, endState }) => withoutConversation(next, id, purgedAt!, endState), state);
}

export function scopesCleanedUp(state: HubState, listed: readonly ConversationSnapshot[], device: DeviceKey): ReadScope[] {
  return newlyCleanedUp(state, listed).map(({ conversation: { id, pmId } }) => ({ kind: "conversation", device, pmId, conversationId: id }));
}

/** Removes everything this computer's state holds about one project, and keeps the reference of each part it does not touch. */
export function withoutPm(state: HubState, pmId: PmId): HubState {
  const samePm = (item: { pmId?: PmId | null }) => item.pmId === pmId;
  const owned = new Set(conversationIdsOf(state, pmId));
  const inPm = (item: { conversationId: number | null }) => item.conversationId !== null && owned.has(item.conversationId);
  const messages = new Set([...owned].flatMap((id) => (state.conversations[id]?.messages ?? []).map((message) => message.id)));
  const projects = new Set(state.projects.filter(samePm).map((project) => project.id));
  const ofPm = (id: number) => id === pmId;
  const ofConversation = (id: number) => owned.has(id);
  const unsentInPm = (message: PendingMessage) => {
    const owner = message.pmId === undefined ? conversationPmOf(state, message.conversationId) : message.pmId;
    return owner === undefined || owner === pmId;
  };
  const items = without(state.router.items, samePm);
  return {
    ...state,
    pms: without(state.pms, (pm) => pm.id === pmId),
    projects: without(state.projects, samePm),
    folders: without(state.folders, (folder) => projects.has(folder.projectId)),
    conversations: omit(state.conversations, ofConversation),
    ...(state.unlisted ? { unlisted: omit(state.unlisted, ofConversation) } : {}),
    sessions: without(state.sessions, (session) => samePm(session) || inPm(session)),
    triggers: without(state.triggers, samePm),
    router: items === state.router.items ? state.router : { ...state.router, items },
    activeTaskGraphs: without(state.activeTaskGraphs, samePm),
    pending: without(state.pending, unsentInPm),
    waiting: waitingWithoutPm(state.waiting, pmId),
    personaRev: omit(state.personaRev, ofPm),
    pendingCardsRev: omit(state.pendingCardsRev, ofPm),
    ...(state.openGroupPmIds ? { openGroupPmIds: without(state.openGroupPmIds, id => id === pmId) } : {}),
    ...(state.idleRevisions ? { idleRevisions: omit(state.idleRevisions, ofPm) } : {}),
    ...(state.workRevision ? { workRevision: omit(state.workRevision, ofPm) } : {}),
    lookups: omit(state.lookups, ofConversation),
    older: omit(state.older, ofConversation),
    ...(state.olderLoaded ? { olderLoaded: omit(state.olderLoaded, ofConversation) } : {}),
    retry: omit(state.retry, (id) => messages.has(id)),
  };
}

/** Numbers are used again, so only the creation time tells a project from a later one. Without it the number has to do. */
export function listsPm(pms: readonly Pm[], id: PmId, createdAt: number | undefined): boolean {
  return pms.some((pm) => pm.id === id && (createdAt === undefined || pm.createdAt === createdAt));
}

/** Projects a complete snapshot no longer lists, or lists as a different project under the same number. */
export function replacedPmIds(state: HubState, snapshot: StateSnapshot): PmId[] {
  return state.pms.filter((pm) => !listsPm(snapshot.pms, pm.id, pm.createdAt)).map((pm) => pm.id);
}

/** What ended while its events were missed. A snapshot may leave a conversation out, so only one it marks as cleaned up counts. */
export function scopesEndedBy(snapshot: StateSnapshot, state: HubState, device: DeviceKey): ReadScope[] {
  const pmIds = replacedPmIds(state, snapshot);
  const rest = snapshot.conversations.filter(({ conversation }) => !pmIds.some((pmId) => pmId === conversationPmOf(state, conversation.id)));
  return [...pmIds.map((pmId) => projectScopeOf(state, device, pmId)), ...scopesCleanedUp(state, rest, device)];
}

export function conversationScopeOf(state: HubState, device: DeviceKey, conversationId: ConversationId): ReadScope {
  return { kind: "conversation", device, pmId: conversationPmOf(state, conversationId) ?? null, conversationId };
}

export function projectScopeOf(state: HubState, device: DeviceKey, pmId: PmId): ReadScope {
  return {
    kind: "project",
    device,
    pmId,
    projectIds: state.projects.filter((project) => project.pmId === pmId).map((project) => project.id),
    conversationIds: conversationIdsOf(state, pmId),
  };
}
