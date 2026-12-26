import type { ReactNode } from "react";
import { DEFAULT_AGENT_VENDOR, isAgentVendor } from "../../../../shared/index.ts";
import type { ConversationId } from "../../../../shared/index.ts";
import { readonlyFallbackNoticeOf, workerMenuFactsOf } from "../../../components/WorkerDetail.tsx";
import type { ShellContent, ShellModel } from "../../../components/WorkPanelShell.tsx";
import { useDeviceRead, useWorkerNow, useWorkPage } from "../../../data-view.ts";
import { projectDeviceLabel } from "../../../devices.ts";
import { useModelCatalog } from "../../../models.tsx";
import { sessionOf, workerPhaseOf } from "../../../selectors.ts";
import { useServerInfo } from "../../../server-info.tsx";
import { sideChatDraftKey } from "../../../side-chat-draft.ts";
import { useUnsavedGuard } from "../../../unsaved-guard.tsx";
import { findBoundTaskNode } from "../../../work-status.ts";
import { useWorkAccess } from "../../../work-visit.ts";
import type { ChatTarget } from "../../chat-place.ts";
import type { PanelContent } from "../panel-content.ts";
import type { SideChats } from "./side-chats.ts";
import { headerStateOf } from "./subject.ts";
import type { WorkerSubject } from "./subject.ts";
import { WorkerPane } from "./WorkerPane.tsx";
import type { ChatNotice } from "../../chat/index.tsx";

type WorkerContent = Extract<PanelContent, { kind: "worker" | "side-chat-draft" }>;

export type WorkerChatSource =
  | { readonly kind: "worker"; readonly target: ChatTarget; readonly onOpenReports: (() => void) | undefined }
  | { readonly kind: "side-chat"; readonly target: ChatTarget }
  | { readonly kind: "draft" };

function useSubject({ state, current }: ShellModel, c: ShellContent, content: WorkerContent) {
  const id = content.kind === "worker" ? content.conversationId : null;
  const access = useWorkAccess();
  const server = useServerInfo();
  const now = useWorkerNow(current.key, content.kind === "worker" ? content.conversationId : content.draft.pmConversationId);
  const view = id === null ? undefined : c.workerView;
  const line = id === null ? undefined : c.workerLine;
  const meta = c.railWorkers.find((worker) => worker.conversationId === id);
  const session = id === null ? null : sessionOf(state, id);
  const vendor = meta?.vendor ?? session?.vendor;
  const isKnownVendor = isAgentVendor(vendor);
  const catalog = useModelCatalog(isKnownVendor ? vendor : DEFAULT_AGENT_VENDOR);
  const isSideChat = id === null || view?.workerKind === "side_chat";
  const workerId = meta?.workerId ?? view?.workerId ?? line?.workerId ?? null;
  const isLookedUp = view !== undefined && access?.pmId === view.conversation.pmId && workerId !== null && !isSideChat && !findBoundTaskNode(c.railGraphs, workerId);
  const records = useWorkPage(access, isLookedUp ? { window: "workers", search: `#${workerId}` } : null);
  const record = isLookedUp && records.first?.kind === "workers" ? records.first.items.find((item) => item.conversationId === id && item.workerId === workerId) : undefined;
  const group = record?.taskGroup;
  const isReadonly = isSideChat || line?.readonly === true;
  const subject: WorkerSubject = {
    key: id === null ? "" : c.keyOf(id),
    kind: isSideChat ? "side-chat" : "worker",
    conversationId: id,
    pmId: content.kind === "side-chat-draft" ? content.draft.pmId : view?.conversation.pmId ?? null,
    title: view?.conversation.title ?? meta?.title ?? line?.title ?? "Worker",
    workerId,
    state: headerStateOf(now),
    session,
    isEnded: id !== null && workerPhaseOf(state, id) === "ended",
    isRunning: session?.activity === "stopping" || session?.status === "running" || session?.activity === "working" || session?.activity === "preparing",
    role: group && record?.roleName ? `${record.roleName}${record.roleRevision == null ? "" : ` r${record.roleRevision}`}` : null,
    facts: workerMenuFactsOf({
      worker: meta,
      session,
      createdAt: view?.conversation.createdAt ?? null,
      endedAt: view?.workerLine?.endedAt ?? null,
      branch: view?.workerBranch ?? meta?.branch ?? line?.branch ?? null,
      readonly: isReadonly,
      isolation: isReadonly && server.platform === "win32" ? readonlyFallbackNoticeOf(server.readonlySandbox, isSideChat ? "main" : view?.workerWorkspace) : null,
      catalog: isKnownVendor ? catalog : null,
    }),
  };
  return {
    subject,
    retryRecords: isLookedUp && access?.online && records.failed ? records.retry : null,
    openReports: access && group && record?.latestReport ? () => access.open({ view: "reports", groupId: group.id, workerId: record.workerId }) : undefined,
  };
}

function hasOrigin(content: WorkerContent, { navigation }: ShellModel) {
  if (content.kind === "side-chat-draft") return content.draft.returnTarget.kind !== "conversation";
  const from = navigation.previousPage;
  return from?.view === "worker" || from?.view === "files" || from?.view === "profile";
}

export function WorkerPage({ content, model, shell, sideChats, onOpenWorker, onBack, onClose, chat }: {
  content: WorkerContent;
  model: ShellModel;
  shell: ShellContent;
  sideChats: SideChats;
  onOpenWorker: (id: ConversationId) => void;
  onBack: (() => void) | undefined;
  onClose: () => void;
  chat: (source: WorkerChatSource, notice: ChatNotice | null) => ReactNode;
}) {
  const { guard } = useUnsavedGuard();
  const { current, fleet, hub } = model;
  const { writable } = useDeviceRead(current.key);
  const { subject: found, retryRecords, openReports } = useSubject(model, shell, content);
  const subject: WorkerSubject = content.kind === "worker" ? found
    : { ...found, key: sideChatDraftKey(content.draft.deviceKey, content.draft.pmId), kind: "draft", title: "Side chat", state: null };
  const source: WorkerChatSource = content.kind === "side-chat-draft" ? { kind: "draft" }
    : subject.kind === "side-chat" ? { kind: "side-chat", target: { device: current.key, conversationId: content.conversationId } }
    : { kind: "worker", target: { device: current.key, conversationId: content.conversationId }, onOpenReports: openReports && (() => guard(openReports)) };
  return (
    <WorkerPane
      subject={subject}
      ready={content.kind === "side-chat-draft" || shell.workerView !== undefined}
      retryRecords={retryRecords}
      sideChats={sideChats}
      computer={projectDeviceLabel(current, fleet.devices)}
      locked={!writable || shell.active?.pm?.archivedAt != null}
      onStop={hub.stop}
      onOpenWorker={onOpenWorker}
      onBack={subject.kind === "worker" || hasOrigin(content, model) ? onBack : undefined}
      onClose={onClose}
      chat={notice => chat(source, notice)}
    />
  );
}
