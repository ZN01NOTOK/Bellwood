import { LRUCache } from "lru-cache";
import { createContext } from "react";
import { createStore, useStore } from "zustand";
import type { MessageId, PendingDecision, PmId, TaskGraphId, TaskNodeKey } from "../shared/index.ts";
import { DECISION_DRAFTS_MAX } from "./limits.ts";
import { cardTarget, onReadScopeRemoved, readDevice, scopeCovers, type CardOwner, type ReadScope } from "./read-scope.ts";

interface DecisionDraftsState {
  drafts: Readonly<Record<string, string>>;
}

interface Draft {
  readonly text: string;
  readonly owner: CardOwner;
}

/** The project whose conversation is on screen, for the cards in it. */
export const CardProject = createContext<PmId | null | undefined>(undefined);

const cache = new LRUCache<string, Draft>({ max: DECISION_DRAFTS_MAX });
const store = createStore<DecisionDraftsState>(() => ({ drafts: {} }));

function snapshotCache(): Readonly<Record<string, string>> {
  const next: Record<string, string> = {};
  for (const [key, { text }] of cache.entries()) {
    next[key] = text;
  }
  return next;
}

export function draftDeviceOf(device: string | null | undefined): string {
  return device === null || device === undefined || device === "" ? "local" : device;
}

export function askDecisionDraftKey(device: string | null | undefined, messageId: MessageId): string {
  return `ask:${draftDeviceOf(device)}:${messageId}`;
}

export function gateDecisionDraftKey(
  device: string | null | undefined,
  graphId: TaskGraphId,
  nodeKey: TaskNodeKey,
  askMessageId: MessageId | null,
): string {
  if (askMessageId !== null) return askDecisionDraftKey(device, askMessageId);
  return `gate:${draftDeviceOf(device)}:${graphId}:${nodeKey}`;
}

export function routerDecisionDraftKey(
  deviceId: string,
  decision: Pick<PendingDecision, "key" | "askMessageId" | "source">,
): string {
  if (decision.askMessageId !== null) return askDecisionDraftKey(deviceId, decision.askMessageId);
  if (decision.source.kind === "gate") {
    return `gate:${draftDeviceOf(deviceId)}:${decision.source.graphId}:${decision.source.nodeKey}`;
  }
  return decision.key;
}

export function getDecisionDraft(key: string): string {
  return cache.get(key)?.text ?? "";
}

/** An unknown `owner` clears the text with any loss on that computer that may cover it. */
export function setDecisionDraft(key: string, value: string, owner: CardOwner = {}): void {
  const prev = cache.peek(key);
  if (value === "") {
    if (prev === undefined) return;
    cache.delete(key);
  } else {
    if (prev?.text === value) return;
    cache.set(key, { text: value, owner });
  }
  store.setState({ drafts: snapshotCache() });
}

export function clearDecisionDraft(key: string): void {
  setDecisionDraft(key, "");
}

export function useDecisionDraft(key: string): string {
  return useStore(store, (state) => state.drafts[key] ?? "");
}

export function resetDecisionDrafts(): void {
  if (cache.size === 0) return;
  cache.clear();
  store.setState({ drafts: {} });
}

/** Names what is sent for a card by the owner of the card. */
export const cardAnswerKey = (device: string | null, owner: CardOwner) => ["card-answer", device, owner] as const;

function ownsDraft(scope: ReadScope, key: string, { owner }: Draft): boolean {
  if (scope.kind === "session") return true;
  const device = /^(?:ask|gate|item):([^:]*):/.exec(key)?.[1];
  return device !== undefined && scopeCovers(scope, cardTarget(readDevice(device === "local" ? "" : device), owner));
}

onReadScopeRemoved((scope) => {
  const gone = [...cache.entries()].filter(([key, draft]) => ownsDraft(scope, key, draft));
  for (const [key] of gone) cache.delete(key);
  if (gone.length > 0) store.setState({ drafts: snapshotCache() });
});
