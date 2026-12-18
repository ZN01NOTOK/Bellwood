import { sideChatDraftKey } from "../side-chat-draft.ts";
import { useUnsavedGuard } from "../unsaved-guard.tsx";
import type { SideChatDraftView } from "../side-panel.ts";
import { useSideChatSend, type SideChatSend } from "../use-side-chat.ts";
import { useServerInfo } from "../server-info.tsx";
import { buildSideChatIntroMessage } from "../../shared/index.ts";
import { AgentHead } from "./Messages.tsx";
import { FileDropZone } from "./FileDropZone.tsx";
import { PanelBody } from "../ui/panel.tsx";
import { WorkPanel, WorkPanelDetailHeader } from "./WorkPanel.tsx";
import { readonlyFallbackNoticeOf } from "./WorkerDetail.tsx";
import type * as React from "react";
import type { SlimeLook } from "../../shared/slimes.ts";
import { DraftComposer, type ComposerLink } from "./Composer.tsx";
import { useDraftStore, type DraftSlot, type StagedFiles } from "../upload.ts";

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
  layout?: "side" | "sheet" | "page";
  sending?: boolean;
  error?: string;
  link?: ComposerLink | null;
  backLabel: string;
  onBack: () => void;
  onClose?: () => void;
  onSend: (text: string, files: File[]) => void | Promise<void>;
}

export function SideChatIntroMessage({ pmName, look }: SideChatIntroMessageProps) {
  const intro = buildSideChatIntroMessage(pmName);
  const split = intro.lastIndexOf("\n");
  return <div className="mb-4">
    <AgentHead identity={{ name: intro.slice(0, split), look }} />
    {"\n"}<p className="type-prose">{intro.slice(split + 1)}</p>
  </div>;
}

export function SideChatDraftPane({ pmName, look, draft, staging, mobile, layout, sending, error, link,
  backLabel, onBack, onClose, onSend }: SideChatDraftPaneProps): React.ReactElement {
  const server = useServerInfo();
  const fallback = readonlyFallbackNoticeOf(server.readonlySandbox, "main");
  return <WorkPanel layout={layout ?? (mobile ? "page" : "side")} label="Side chat"
    header={<WorkPanelDetailHeader title={<h1 className="type-panel-title truncate text-foreground">Side chat</h1>}
      backLabel={backLabel} onBack={onBack} onClose={onClose} closeLabel="Hide work panel"
      actions={fallback !== null ? (
        <span
          title={fallback.title}
          className="type-meta shrink-0 whitespace-nowrap rounded-xs bg-warn px-2 py-0.5 font-medium text-warn-foreground"
        >
          {fallback.pill}
        </span>
      ) : undefined} />}>
    <PanelBody mode="edge">
      <FileDropZone className="chat-text flex min-h-0 flex-1 flex-col" onFiles={staging.add}>
        <div role="log" aria-label="Messages" className="messages min-h-0 flex-1 overflow-y-auto pt-8 pb-12">
          <SideChatIntroMessage pmName={pmName} look={look} />
        </div>
        <div className="chat-column relative z-10 -mt-6 w-full shrink-0 composer-dock">
          {error && <div role="alert" className="type-row mb-2 text-danger">{error}</div>}
          <DraftComposer draft={draft} staging={staging} disabled={sending} autoFocus={!mobile} link={link}
            placeholder="Message the side chat…" onSend={onSend} />
        </div>
      </FileDropZone>
    </PanelBody>
  </WorkPanel>;
}

export function SideChatDraftPanel({ view, send, backToPreview, ...props }: Omit<SideChatDraftPaneProps, "onSend" | "draft" | "backLabel"> & {
  view: SideChatDraftView;
  send: SideChatSend;
  backToPreview: boolean;
}) {
  const drafts = useDraftStore<string>(false);
  const key = sideChatDraftKey(view.deviceKey, view.pmId);
  const { busy, error, submit } = useSideChatSend(send);
  const { guard } = useUnsavedGuard();
  const target = view.returnTarget;
  const backLabel = backToPreview ? "Back to preview" : target.kind === "worker" ? "Back to Worker" :
    target.kind === "info" ? (props.mobile ? "Back to Info" : "Back to profile") :
    target.kind === "files" ? "Back to files" : target.kind === "conversation" ? "Back to conversation" :
    !props.mobile ? "Back to work" : target.tab === "completed" ? "Back to Completed" : "Back to Active";
  return <SideChatDraftPane {...props} backLabel={backLabel} draft={drafts.of(key)}
    sending={busy} error={error} onSend={(text, files) => guard(() => {
      props.staging.track(submit(text, files).then(() => undefined));
    })} />;
}
