import { useMemo, useRef } from "react";
import type { RefObject } from "react";
import type { Pm, SessionState } from "../../../../shared/index.ts";
import type { ShellContent } from "../../../components/WorkPanelShell.tsx";
import { useDeviceRead, useWorkerNow } from "../../../data-view.ts";
import type { DeviceHub } from "../../../device-hub.ts";
import type { DeviceKey } from "../../../devices.ts";
import { MINUTE_TICK_MS } from "../../../limits.ts";
import type { WorkerOutcome, WorkerPhase } from "../../../selectors.ts";
import type { ConversationView, PendingMessage } from "../../../state.ts";
import type { DraftSlot, StagedFiles } from "../../../upload.ts";
import { useNow } from "../../../useNow.ts";
import { useStop } from "../../../useStop.ts";
import { ClosedInput } from "./ClosedInput.tsx";
import { closedOf } from "./closed.ts";
import { noticeOf } from "./edge.ts";
import type { ChatNotice } from "./edge.ts";
import { InputEditor } from "./InputEditor.tsx";

/** What the message box needs to know about its conversation. */
export interface InputSource {
  readonly view: ConversationView;
  readonly session: SessionState | null;
  readonly pending: readonly PendingMessage[];
  /** The project manager of the project, for a Worker too. */
  readonly pm: Pm | null;
  readonly personaRev: number;
  readonly project: string;
  readonly computer: string;
  /** Only for a Worker or a side chat. */
  readonly worker: { readonly phase: WorkerPhase; readonly outcome: Pick<WorkerOutcome, "at" | "line"> | null } | null;
  /** Questions and permissions of this conversation that wait for an answer. */
  readonly waiting?: number | undefined;
}

/** The commands of the computer that the conversation is on. */
export interface InputCommands extends Pick<DeviceHub, "stop" | "rewind" | "retrySend">, Pick<ShellContent, "send"> {
  readonly actions: Pick<ShellContent["actions"], "retry" | "onRetryMessage">;
}

export interface ChatInputProps {
  readonly device: DeviceKey;
  readonly source: InputSource;
  readonly commands: InputCommands;
  readonly draft: DraftSlot;
  readonly staging: StagedFiles;
  /** The side panel has no model picker. */
  readonly place?: "main" | "panel" | undefined;
  readonly autoFocus?: boolean | undefined;
  /** Where files may be dropped, such as the whole conversation. Without it, on the box itself. */
  readonly dropZone?: RefObject<HTMLElement | null> | undefined;
  readonly onManageProviders?: (() => void) | undefined;
  /** Something the reader did in the panel around the conversation, such as Stop, and that did not work. */
  readonly notice?: ChatNotice | null | undefined;
  /** Opens every report of a Worker. Without it there is no button. */
  readonly onOpenReports?: (() => void) | undefined;
}

/** One visit to the message box of a conversation, or what stands there while nobody can write. */
export function InputVisit({ device, source, commands, draft, staging, place = "main", autoFocus = false, dropZone, onManageProviders, notice, onOpenReports }: ChatInputProps) {
  const { view, session, pending, pm, project, computer, worker } = source;
  const { id, kind } = view.conversation;
  const read = useDeviceRead(device);
  const workerNow = useWorkerNow(device, id);
  const now = useNow(MINUTE_TICK_MS);
  const isQueued = useMemo(() => pending.some(({ phase }) => phase === "sending") || view.messages.some(({ sender, status }) => sender === "user" && status === "queued"), [pending, view.messages]);
  const stop = useStop(session, () => commands.stop(id), isQueued);
  const closed = closedOf({ computer, device: read, project, archivedAt: pm?.archivedAt ?? null, worker: kind === "worker" && worker ? { ...worker, now: workerNow } : null, now });

  const isPreparing = worker?.phase === "preparing";
  const outside = notice ? noticeOf(notice) : null;
  const hadFocus = useRef(autoFocus);
  if (closed) return <ClosedInput id={`${device}:${id}`} closed={closed} pmId={read.writable ? pm?.id ?? null : null} draft={draft} staging={staging} notice={outside} onOpenReports={onOpenReports} />;
  return (
    <InputEditor
      source={source}
      commands={commands}
      onSend={(text, files) => staging.track(commands.send(id, text, files))}
      needsPermission={kind === "worker" && view.workerKind !== "side_chat" && workerNow.state === "waiting" && workerNow.waitingFor === "you"}
      outside={outside}
      draft={draft}
      staging={staging}
      stop={isPreparing ? { ...stop, busy: false } : stop}
      canWrite={read.writable && !isPreparing}
      showModel={kind === "pm" && place === "main"}
      dropZone={dropZone}
      hadFocus={hadFocus}
      onManageProviders={onManageProviders}
    />
  );
}

/** The message box of a conversation, as wide as the place it is given. What is typed and staged lives in `draft` and `staging`, never here. */
export function ChatInput({ device, source, commands, draft, staging, place, autoFocus, dropZone, onManageProviders, notice, onOpenReports }: ChatInputProps) {
  return <InputVisit key={`${device}:${source.view.conversation.id}`} device={device} source={source} commands={commands} draft={draft} staging={staging} place={place} autoFocus={autoFocus} dropZone={dropZone} onManageProviders={onManageProviders} notice={notice} onOpenReports={onOpenReports} />;
}
