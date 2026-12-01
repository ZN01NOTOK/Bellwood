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
  originOf(conversationId: ConversationId | null): WorkPanelReturnTarget | null;
  take(conversationId: ConversationId): WorkPanelReturnTarget | null;
  retainThrough(conversationId: ConversationId | null): void;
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
  const visits: { conversationId: ConversationId; target: WorkPanelReturnTarget }[] = [];
  const lastVisit = (id: ConversationId | null) => visits.findLastIndex(visit => visit.conversationId === id);
  return {
    set(conversationId, target) {
      visits.push({ conversationId, target });
      if (visits.length > maxEntries) visits.shift();
    },
    get: id => visits[lastVisit(id)]?.target ?? null,
    originOf(id) {
      let target: WorkPanelReturnTarget | null = null;
      for (let i = lastVisit(id); i >= 0; i--) {
        const visit = visits[i]!;
        if (visit.conversationId !== id) continue;
        target = visit.target;
        if (target.kind !== "worker") break;
        id = target.workerId;
      }
      return target;
    },
    take(id) {
      const index = lastVisit(id);
      return index < 0 ? null : visits.splice(index, 1)[0]!.target;
    },
    retainThrough(id) { visits.splice(lastVisit(id) + 1); },
    get size() { return visits.length; },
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
