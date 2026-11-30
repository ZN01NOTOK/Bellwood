// Invariant: SideChatDraftPane renders client-only PM intro copy and bottom-aligned composer without creating any backend side_chat Worker until first send.
import type * as React from "react";
import type { SlimeLook } from "../../shared/slimes.ts";
import type { ComposerLink } from "./Composer.tsx";
import type { DraftSlot, StagedFiles } from "../upload.ts";

export interface SideChatIntroMessageProps {
  pmName: string;
  look: SlimeLook;
}

export interface SideChatDraftPaneProps {
  pmName: string;
  look: SlimeLook;
  draft: DraftSlot;
  staging: StagedFiles;
  mobile?: boolean;
  sending?: boolean;
  error?: string;
  link?: ComposerLink | null;
  backLabel: string;
  onBack: () => void;
  onClose?: () => void;
  onSend: (text: string, files: File[]) => void | Promise<void>;
}

/**
 * Precondition: pmName and look describe the owning Project Manager.
 * Postcondition: renders a client-only agent message with the PM's slime avatar and buildSideChatIntroMessage(pmName) copy; never persists to SQLite or alters LLM prompts.
 */
export function SideChatIntroMessage(_props: SideChatIntroMessageProps): React.ReactElement {
  throw new Error("Not implemented");
}

/**
 * Precondition: mounted only while WorkPanelContent.kind === "side_chat_draft".
 * Postcondition: renders WorkPanelDetailHeader (back arrow, Side chat title, optional Hide work panel X), SideChatIntroMessage, inline error if any, and bottom-aligned DraftComposer with zero backend creation until onSend fires.
 */
export function SideChatDraftPane(_props: SideChatDraftPaneProps): React.ReactElement {
  throw new Error("Not implemented");
}
