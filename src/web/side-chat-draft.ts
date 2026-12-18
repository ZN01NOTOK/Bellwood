import { hasSideChatInitialInput, MAX_OPEN_SIDE_CHATS_PER_PM } from "../shared/index.ts";
import type { ConversationId, PmId, StartSideChatRequest, StartSideChatResponse } from "../shared/index.ts";
import type { SideChatDraftView } from "./side-panel.ts";

export interface SideChatDraftScope {
  readonly deviceKey: string;
  readonly pmId: PmId;
  readonly pmConversationId: ConversationId;
}

export interface SubmitSideChatDraftInput {
  readonly draft: SideChatDraftView;
  readonly text: string;
  readonly files: readonly File[];
  readonly clientId: string;
  readonly openSideChatCount: number;
  readonly upload: (files: readonly File[]) => Promise<readonly { id: string }[]>;
  readonly startSideChat: (pmId: PmId, input: StartSideChatRequest) => Promise<StartSideChatResponse>;
}

export function sideChatDraftKey(deviceKey: string, pmId: PmId): string {
  return `side-chat:${deviceKey}:${pmId}`;
}

export function activeSideChatDraftFor(draft: SideChatDraftView | null, scope: SideChatDraftScope | null): SideChatDraftView | null {
  return draft && scope && draft.deviceKey === scope.deviceKey && draft.pmId === scope.pmId &&
    draft.pmConversationId === scope.pmConversationId ? draft : null;
}

export async function submitSideChatDraft(input: SubmitSideChatDraftInput): Promise<StartSideChatResponse> {
  const { draft, text, files, clientId } = input;
  if (!hasSideChatInitialInput(text, files.length)) throw new Error("Enter a message or attach a file");
  if (input.openSideChatCount >= MAX_OPEN_SIDE_CHATS_PER_PM) throw new Error("End an open side chat first");
  const attachments = await input.upload(files);
  return input.startSideChat(draft.pmId, {
    clientId, initialText: text.trim(), attachmentIds: attachments.map(file => file.id),
  });
}
