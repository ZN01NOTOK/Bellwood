import type { Change, PmId } from "../shared/index.ts";
import type { HubAction, HubState } from "./state.ts";

export interface ReadTimes {
  readonly snapshot: number;
  /** Last change that belongs to the computer rather than to one project. */
  readonly device: number;
  readonly pms: Readonly<Record<PmId, number | undefined>>;
}

function changedPm(state: HubState, { data }: Change): PmId | null {
  const ofConversation = (id: number | null) => (id === null ? null : (state.conversations[id]?.conversation.pmId ?? null));
  if ("pmId" in data) return data.pmId ?? null;
  if ("pm" in data) return data.pm.id;
  if ("project" in data) return data.project.pmId;
  if ("projectId" in data) return state.projects.find((project) => project.id === data.projectId)?.pmId ?? null;
  if ("graph" in data) return data.graph.pmId;
  if ("trigger" in data) return data.trigger.pmId;
  if ("triggerId" in data) return state.triggers.find((trigger) => trigger.id === data.triggerId)?.pmId ?? null;
  if ("item" in data) return data.item.pmId;
  if ("message" in data) return ofConversation(data.message.conversationId);
  if ("session" in data) return data.session.pmId ?? ofConversation(data.session.conversationId);
  if ("conversation" in data) return data.conversation.pmId;
  if ("conversationId" in data) return ofConversation(data.conversationId);
  return "turn" in data ? ofConversation(data.turn.conversationId) : null;
}

/** Records when content arrived. Pending sends, older pages, lookups and link changes leave the times alone. */
export function withReadTimes(before: HubState, after: HubState, action: HubAction, now: number): HubState {
  if (action.type === "loaded") return { ...after, readAt: { snapshot: now, device: now, pms: {} } };
  if (action.type !== "change" || after.seq === before.seq || before.readAt === undefined) return after;
  const pmId = changedPm(before, action.change);
  if (pmId === null) return { ...after, readAt: { ...before.readAt, device: now } };
  const pms = { ...before.readAt.pms, [pmId]: action.change.type === "pm.removed" ? undefined : now };
  return { ...after, readAt: { ...before.readAt, pms } };
}

export function readTimeOf({ readAt }: Pick<HubState, "readAt">, pmId: PmId | null): number | null {
  if (readAt === undefined) return null;
  return pmId === null ? readAt.device : (readAt.pms[pmId] ?? readAt.snapshot);
}
