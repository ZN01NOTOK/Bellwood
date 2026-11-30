import { LRUCache } from "lru-cache";
import { hasSideChatInitialInput, MAX_OPEN_SIDE_CHATS_PER_PM } from "../shared/index.ts";
import { MAX_SIDE_CHAT_RETURN_TARGETS } from "./limits.ts";
import type { ConversationId, PmId, StartSideChatRequest, StartSideChatResponse } from "../shared/index.ts";
import type { SideChatDraftView, WorkPanelReturnTarget } from "./side-panel.ts";

export interface SideChatDraftScope {
  readonly deviceKey: string;
  readonly pmId: PmId;
  readonly pmConversationId: ConversationId;
}

export interface ReturnTargetStore {
  set(conversationId: ConversationId, target: WorkPanelReturnTarget): void;
  get(conversationId: ConversationId): WorkPanelReturnTarget | null;
  take(conversationId: ConversationId): WorkPanelReturnTarget | null;
  delete(conversationId: ConversationId): void;
  readonly size: number;
}

export interface SubmitSideChatDraftInput {
  readonly draft: SideChatDraftView;
  readonly text: string;
  readonly files: readonly File[];
  readonly clientId: string;
  readonly openSideChatCount: number;
  readonly upload: (files: readonly File[]) => Promise<readonly { id: string }[]>;
  readonly startSideChat: (pmId: PmId, input: StartSideChatRequest) => Promise<StartSideChatResponse>;
  readonly returnTargets: ReturnTargetStore;
}

export function sideChatDraftKey(deviceKey: string, pmId: PmId): string {
  return `side-chat:${deviceKey}:${pmId}`;
}

export function activeSideChatDraftFor(draft: SideChatDraftView | null, scope: SideChatDraftScope | null): SideChatDraftView | null {
  return draft && scope && draft.deviceKey === scope.deviceKey && draft.pmId === scope.pmId &&
    draft.pmConversationId === scope.pmConversationId ? draft : null;
}

export function createReturnTargetStore(maxEntries = MAX_SIDE_CHAT_RETURN_TARGETS): ReturnTargetStore {
  const targets = new LRUCache<ConversationId, WorkPanelReturnTarget>({ max: maxEntries });
  return {
    set: (id, target) => { targets.set(id, target); },
    get: id => targets.peek(id) ?? null,
    take(id) {
      const target = targets.peek(id) ?? null;
      targets.delete(id);
      return target;
    },
    delete: id => { targets.delete(id); },
    get size() { return targets.size; },
  };
}

export async function submitSideChatDraft(input: SubmitSideChatDraftInput): Promise<StartSideChatResponse> {
  const { draft, text, files, clientId } = input;
  if (!hasSideChatInitialInput(text, files.length)) throw new Error("Enter a message or attach a file");
  if (input.openSideChatCount >= MAX_OPEN_SIDE_CHATS_PER_PM) throw new Error("End an open side chat first");
  const attachments = await input.upload(files);
  const created = await input.startSideChat(draft.pmId, {
    clientId, initialText: text.trim(), attachmentIds: attachments.map(file => file.id),
  });
  input.returnTargets.set(created.conversationId, draft.returnTarget);
  return created;
}
