import { hasSideChatInitialInput, MAX_OPEN_SIDE_CHATS_PER_PM } from "../shared/index.ts";
import type { ConversationId, PmId, StartSideChatResponse } from "../shared/index.ts";
import type { HubClient } from "./client.ts";
import { holdRead, type ReadTarget } from "./read-scope.ts";
import type { SideChatDraftView } from "./side-panel.ts";
import { uploadThenSend } from "./upload.ts";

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
  readonly replay?: boolean;
  readonly onStart?: (ids: string[]) => void;
  readonly client: Pick<HubClient, "postUpload" | "startSideChat">;
}

export function sideChatDraftKey(deviceKey: string, pmId: PmId): string {
  return `side-chat:${deviceKey}:${pmId}`;
}

/** Whose side chat it is. The draft, its files and what is being sent end with it. */
export function sideChatOwner({ deviceKey, pmId, pmConversationId }: SideChatDraftScope): ReadTarget {
  return { device: deviceKey, pmId, conversationId: pmConversationId };
}

export function activeSideChatDraftFor(draft: SideChatDraftView | null, scope: SideChatDraftScope | null): SideChatDraftView | null {
  return draft && scope && draft.deviceKey === scope.deviceKey && draft.pmId === scope.pmId &&
    draft.pmConversationId === scope.pmConversationId ? draft : null;
}

export async function submitSideChatDraft(input: SubmitSideChatDraftInput): Promise<StartSideChatResponse> {
  const { draft, text, files, clientId, client } = input;
  if (!hasSideChatInitialInput(text, files.length)) throw new Error("Enter a message or attach a file");
  if (!input.replay && input.openSideChatCount >= MAX_OPEN_SIDE_CHATS_PER_PM) throw new Error("End an open side chat first");
  return uploadThenSend(files, { client, held: holdRead(sideChatOwner(draft)) }, attachments => {
    const attachmentIds = attachments.map(file => file.id);
    input.onStart?.(attachmentIds);
    return client.startSideChat(draft.pmId, { clientId, initialText: text.trim(), attachmentIds });
  });
}
