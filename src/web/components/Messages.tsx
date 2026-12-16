import { StreamingReply, type StreamSource } from "./StreamingReply.tsx";
import { Bell, CalendarClock, Check, CircleX, Clock, Copy, FolderMinus, FolderPlus, Info, MessageSquare, RefreshCw, UserPen, type Icon } from "../ui/icons.ts";
import { memo, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  askOf,
  attachmentsOf,
  extractAskCard,
  isBlankAgentTextMessage,
  isRewoundMessage,
  sanitizeAgentText,
  sentFilesOf,
  sentFilesOfDeliverables,
  systemEventOf,
  systemNoticeText,
  workerEventOf,
  workerPickOf,
  type AgentVendor,
  type ConversationId,
  type Deliverable,
  type Message,
  type MessageId,
  type PersonaChangeId,
  type SystemMessageMeta,
  type WorkerMessageMeta,
} from "../../shared/index.ts";
import { ApiError } from "../client.ts";
import { describeFailure } from "../../shared/errors.ts";
import { errorLine, errorTitle, formatTime, workerLineParts } from "../format.ts";
import { cn } from "../lib/utils.ts";
import { workedForMsOf, type TurnItem } from "../selectors.ts";
import type { PendingMessage, RetryPhase } from "../state.ts";
import { describeSystemEvent, type EventIconName } from "../system-events.ts";
import { turnProgress } from "../turn-progress.ts";
import { Button } from "../ui/button.tsx";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "../ui/collapsible.tsx";
import { AskCard } from "./AskCard.tsx";
import { AttachmentList } from "./Attachments.tsx";
import { Avatar } from "./Avatar.tsx";
import type { SlimeLook } from "../../shared/slimes.ts";
import { DeliverableFiles } from "./Deliverables.tsx";
import { ThreadCard } from "./ThreadCard.tsx";
import { TurnProgress } from "./TurnProgress.tsx";
import { WorkerPickTag } from "./WorkerPickTag.tsx";
import { COPIED_RESET_MS } from "./CodeBlock.tsx";
import { displayText, Markdown } from "./Markdown.tsx";
import { AppApprovalCard } from "./AppApprovalCard.tsx";
import { SandboxApprovalCard } from "./SandboxApprovalCard.tsx";
import { UserBlockerCard } from "./UserBlockerCard.tsx";
import { WorkerReportText } from "./WorkerReportText.tsx";
import { ContinueKey, RESUME_KEY, RetryMenu, switchableFailure, type ResumeContext } from "./RetryMenu.tsx";
import type { TurnSummary } from "../../shared/turn.ts";
import { leanReportOf } from "../worker-report-view.ts";

export interface AgentIdentity {
  name: string;
  look: SlimeLook;
  neutral?: boolean;
}

export interface MessageActions {
  onOpenWorker: (workerConversationId: ConversationId) => void;
  openWorkerId?: ConversationId | null;
  retry: Record<MessageId, RetryPhase | undefined>;
  onRetryMessage: (messageId: MessageId, vendor?: AgentVendor) => void;
  resume?: ResumeContext;
  onRevertPersona: (changeId: PersonaChangeId) => Promise<void>;
  vendorOf?: (conversationId: ConversationId, sessionId?: import("../../shared/index.ts").SessionId | null) => AgentVendor | undefined;
  onAnswerAsk?: (messageId: MessageId, body: { clientId: string; choice: string | null; note?: string }) => Promise<void>;
}

export const BUBBLE = "rounded-sm w-fit max-w-full px-4 py-2.5 leading-relaxed";
export const SECONDARY = "text-minor text-muted-foreground";
export const TEXT_BUTTON = "touch-target cursor-pointer transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-border-focus";

export function AgentHead({
  identity,
  avatar,
  onClick,
  trailing,
  working = false,
}: {
  identity: AgentIdentity;
  avatar?: React.ReactNode;
  onClick?: () => void;
  trailing?: React.ReactNode;
  working?: boolean;
}) {
  const icon = <span className="relative flex shrink-0">{avatar ?? <Avatar look={identity.look} size={26} neutral={identity.neutral} working={working} />}</span>;
  const name = <div className="type-control min-w-0 truncate text-muted-foreground">{identity.name}</div>;
  return (
    <div className="mb-1.5 flex min-w-0 items-center gap-2" data-slot="agent-head">
      {onClick ? (
        <button type="button" className={cn("inline-flex min-w-0 items-center gap-2", TEXT_BUTTON)} onClick={onClick}>
          {icon}
          {name}
        </button>
      ) : (
        <>
          {icon}
          {name}
        </>
      )}
      {trailing}
    </div>
  );
}


const NO_DELIVERABLES: readonly Deliverable[] = [];

export const AgentText = memo(function AgentText({
  message,
  highlighted,
  onAnswerAsk,
  leanReports = false,
}: {
  message: Message;
  highlighted: boolean;
  onAnswerAsk?: MessageActions["onAnswerAsk"];
  leanReports?: boolean;
}) {
  const deliverables = useMemo(() => askOf(message)?.deliverables ?? NO_DELIVERABLES, [message.sender, message.meta]);
  const files = useMemo(() => {
    const own = sentFilesOf(message);
    if (deliverables.length === 0) return own;
    const hrefs = new Set(own.map((f) => f.href));
    const extra = sentFilesOfDeliverables(deliverables).filter((f) => !hrefs.has(f.href));
    return extra.length === 0 ? own : [...own, ...extra];
  }, [message.meta, deliverables]);
  const text = useMemo(() => sanitizeAgentText(message.text), [message.text]);
  const askCard = useMemo(() => extractAskCard({ sender: message.sender, meta: message.meta, text }), [message.sender, message.meta, text]);
  const blocker = askCard === null ? askOf(message) : null;
  const leanReport = useMemo(() => (leanReports && blocker?.blockerRef === undefined && askCard === null ? leanReportOf(text) : null), [leanReports, blocker, askCard, text]);
  if (isBlankAgentTextMessage(message)) return null;
  return (
    <article
      className={cn("flex w-full min-w-0 flex-col items-start gap-1.5", highlighted && "rounded-sm outline-2 outline-offset-4 outline-border-focus")}
      data-side="left"
      data-message-id={message.id}
      data-highlighted={highlighted ? "true" : undefined}
    >
      {blocker?.appApprovalRef !== undefined ? (
        <AppApprovalCard
          {...blocker.appApprovalRef}
          text={text}
          answered={blocker.answered === true}
          chosenOption={blocker.chosenOption}
          closed={blocker.closed === true}
          className="w-full max-w-[min(100%,36rem)]"
        />
      ) : blocker?.sandboxApprovalRef !== undefined ? (
        <SandboxApprovalCard
          approvalId={blocker.sandboxApprovalRef.approvalId}
          text={text}
          answered={blocker.answered === true}
          chosenOption={blocker.chosenOption}
          closed={blocker.closed === true}
          className="w-full max-w-[min(100%,36rem)]"
        />
      ) : blocker?.blockerRef !== undefined ? (
        <UserBlockerCard
          blockerId={blocker.blockerRef.blockerId}
          text={text}
          answered={blocker.answered === true}
          className="w-full max-w-[min(100%,36rem)]"
        />
      ) : askCard ? (
        <AskCard card={askCard} files={files} deliverables={deliverables} messageId={message.id} onAnswerAsk={onAnswerAsk} />
      ) : leanReport !== null ? (
        <WorkerReportText report={leanReport} message={message} />
      ) : (
        <div className="w-full min-w-0 leading-relaxed">
          <Markdown text={displayText(text)} files={files} messageId={message.id} />
          <DeliverableFiles deliverables={deliverables} className="mt-2" />
        </div>
      )}
    </article>
  );
});

export function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), COPIED_RESET_MS);
    return () => clearTimeout(timer);
  }, [copied]);
  const copy = () => {
    navigator.clipboard?.writeText(text).then(
      () => setCopied(true),
      () => {},
    );
  };
  return (
    <Button variant="ghost" size="icon" className="-ml-2 size-7" aria-label={copied ? "Copied" : "Copy"} title={copied ? "Copied" : "Copy"} onClick={copy}>
      {copied ? <Check className="size-pixel-sm" aria-hidden="true" /> : <Copy className="size-pixel-sm" aria-hidden="true" />}
    </Button>
  );
}

type Turn = Pick<TurnItem, "work" | "checklists" | "parts" | "startedAt" | "endedAt"> & Partial<Pick<TurnItem, "turnId" | "durationMs">>;

const EMPTY_REVERTED: ReadonlySet<PersonaChangeId> = new Set();

function sameList<T>(a: readonly T[], b: readonly T[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function sameIdentity(a: AgentIdentity, b: AgentIdentity): boolean {
  return a === b || (a.name === b.name && a.look === b.look && a.neutral === b.neutral);
}

let lastReverted: ReadonlySet<PersonaChangeId> = EMPTY_REVERTED;

export function revertedChangeIds(messages: readonly Message[]): ReadonlySet<PersonaChangeId> {
  let ids: Set<PersonaChangeId> | null = null;
  for (const m of messages) {
    const event = systemEventOf(m);
    if (event?.event === "persona.changed" && event.revertOf !== null) {
      ids ??= new Set<PersonaChangeId>();
      ids.add(event.revertOf);
    }
  }
  if (ids === null) return EMPTY_REVERTED;
  if (ids.size === lastReverted.size && [...ids].every((id) => lastReverted.has(id))) return lastReverted;
  lastReverted = ids;
  return ids;
}

export const TurnView = memo(
  function TurnView({
    turn,
    identity,
    status,
    stepStartedAt = null,
    streamingText,
    streamSource,
    actions,
    highlightId,
    revertedChanges,
    leanReports = false,
    failedTurn = null,
    failedNotice = null,
  }: {
    turn: Turn;
    identity: AgentIdentity;
    status?: React.ReactNode;
    stepStartedAt?: number | null;
    streamingText?: string | null;
    streamSource?: StreamSource;
    actions: MessageActions;
    highlightId?: MessageId | null;
    revertedChanges?: ReadonlySet<PersonaChangeId>;
    leanReports?: boolean;
    /** The conversation's last turn when it failed after producing output and can still be continued. */
    failedTurn?: TurnSummary | null;
    /** `failedTurn`'s failed continuation notice, which carries the latest failure reason and session. */
    failedNotice?: Message | null;
  }) {
    const liveText = streamingText ? displayText(streamingText) : "";
    const hasLiveText = liveText.trim() !== "";
    const duration = workedForMsOf(turn);
    const tracked = turn.turnId != null;
    const running = tracked ? duration === null : status != null || hasLiveText;
    const texts = turn.parts.filter((m) => m.sender === "agent");
    const lastText = texts.at(-1);
    const reverted = revertedChanges ?? revertedChangeIds(turn.parts);
    const progress = turnProgress(turn.work, turn.checklists);
    return (
      <div className="mt-6 flex flex-col [[data-list-head]>&]:mt-2" data-turn data-side="left" data-running={running ? "true" : undefined}>
        <AgentHead identity={identity} working={running} />
        <div className="flex flex-col gap-2.5">
          {turn.parts.map((m) =>
            m.sender === "agent" ? (
              <AgentText key={m.id} message={m} highlighted={m.id === highlightId} onAnswerAsk={actions.onAnswerAsk} leanReports={leanReports} />
            ) : (
              <TurnNotice key={m.id} message={m} identity={identity} actions={actions} revertedChanges={reverted} />
            ),
          )}
          {streamSource ? <StreamingReply source={streamSource} legacy={streamingText} /> : hasLiveText && (
            <article className="flex w-full min-w-0 flex-col items-start gap-1.5" data-side="left" data-streaming="true">
              <div className="w-full min-w-0 leading-relaxed">
                <Markdown text={liveText} />
              </div>
            </article>
          )}
          <div className="flex flex-col gap-1 empty:hidden">
            <TurnProgress
              progress={progress}
              running={running}
              status={status ?? null}
              stepStartedAt={stepStartedAt}
              workedForMs={duration}
              showDuration={tracked}
              onOpenWorker={actions.onOpenWorker}
            />
            {!running && failedTurn !== null && actions.resume !== undefined && failedTurn.failureReason !== null && (
              <ContinueKey
                key={failedTurn.id}
                turn={failedTurn}
                failure={describeFailure(failedNotice?.failureReason ?? failedTurn.failureReason, {
                  vendor: actions.vendorOf?.(failedTurn.conversationId, failedNotice?.sessionId ?? failedTurn.sessionId),
                })}
                resume={actions.resume}
              />
            )}
            {!running && lastText && (
              <div className="flex items-center gap-1 text-xs text-muted-foreground tabular-nums pointer-coarse:min-h-11">
                <CopyButton text={texts.map((m) => sanitizeAgentText(m.text)).join("\n\n")} />
                <span>{formatTime(lastText.createdAt)}</span>
              </div>
            )}
          </div>
        </div>
      </div>
    );
  },
  (prev, next) =>
    prev.turn.startedAt === next.turn.startedAt &&
    prev.turn.endedAt === next.turn.endedAt &&
    prev.turn.turnId === next.turn.turnId &&
    prev.turn.durationMs === next.turn.durationMs &&
    sameList(prev.turn.work, next.turn.work) &&
    sameList(prev.turn.checklists, next.turn.checklists) &&
    sameList(prev.turn.parts, next.turn.parts) &&
    sameIdentity(prev.identity, next.identity) &&
    prev.status === next.status &&
    prev.stepStartedAt === next.stepStartedAt &&
    prev.streamSource === next.streamSource &&
    prev.streamingText === next.streamingText &&
    prev.actions === next.actions &&
    prev.highlightId === next.highlightId &&
    prev.revertedChanges === next.revertedChanges &&
    prev.leanReports === next.leanReports &&
    prev.failedTurn === next.failedTurn &&
    prev.failedNotice === next.failedNotice,
);

type RevertPhase = "idle" | "busy" | "done" | "conflict" | "error";

const EVENT_ROW = "flex w-full items-center gap-1.5 px-1 py-0.5 text-left text-xs leading-4";
const EVENT_TEXT = "min-w-0 truncate text-muted-foreground";
const EVENT_TRIGGER =
  "event-strip-trigger cursor-pointer focus-visible:outline-2 focus-visible:outline-border-focus focus-visible:outline-offset-[-2px] disabled:cursor-default pointer-coarse:min-h-11";
const EVENT_ACTION =
  "touch-target inline-flex shrink-0 cursor-pointer items-center rounded-sm px-1 text-xs font-medium text-brand-ink hover:underline focus-visible:outline-2 focus-visible:outline-border-focus disabled:cursor-default disabled:text-disabled-foreground disabled:no-underline pointer-coarse:min-h-11";

function RevertButton({
  changeId,
  reverted = false,
  onRevert,
}: {
  changeId: PersonaChangeId;
  reverted?: boolean;
  onRevert: MessageActions["onRevertPersona"];
}) {
  const [phase, setPhase] = useState<RevertPhase>("idle");
  if (reverted || phase === "done") {
    return <span className="px-2 text-xs text-muted-foreground">Undone</span>;
  }
  const revert = () => {
    setPhase("busy");
    onRevert(changeId).then(
      () => setPhase("done"),
      (err: unknown) => setPhase(err instanceof ApiError && err.status === 409 ? "conflict" : "error"),
    );
  };
  return (
    <>
      {phase === "conflict" && <span className="text-xs text-danger">Only the latest change can be undone</span>}
      {phase === "error" && <span className="text-xs text-danger">Couldn't undo</span>}
      <button type="button" className={EVENT_ACTION} disabled={phase === "busy"} onClick={revert}>
        {phase === "busy" ? "Undoing…" : "Undo"}
      </button>
    </>
  );
}

const EVENT_ICONS: Readonly<Record<EventIconName, Icon>> = {
  "folder-plus": FolderPlus,
  "folder-minus": FolderMinus,
  "user-pen": UserPen,
  calendar: CalendarClock,
  clock: Clock,
  refresh: RefreshCw,
  error: CircleX,
  info: Info,
  "worker-message": MessageSquare,
};

const WORKER_NOTICE_ICONS: Partial<Record<WorkerMessageMeta["event"], Icon>> = {
  user_message: MessageSquare,
};

function EventIcon({ icon: Icon, danger = false }: { icon: Icon; danger?: boolean }) {
  return <Icon className={cn("size-pixel-sm shrink-0", danger ? "text-danger" : "text-muted-foreground")} aria-hidden="true" />;
}

function EventLabel({ label, danger = false }: { label: string; danger?: boolean }) {
  return <span className={cn("mr-1 font-medium", danger ? "text-danger" : "text-foreground")}>{label}</span>;
}

function EventStripShell({
  inTurn = false,
  grouped = false,
  children,
}: {
  inTurn?: boolean;
  grouped?: boolean;
  children: React.ReactNode;
}) {
  return (
    <div
      data-event-group={grouped ? "true" : undefined}
      className={cn(
        "event-strip-shell w-full min-w-0 overflow-hidden rounded-sm",
        inTurn ? "mt-1" : "mt-2",
      )}
    >
      {children}
    </div>
  );
}

function EventRow({
  icon,
  tag,
  danger = false,
  title,
  trailing,
  children,
}: {
  icon: Icon;
  tag: string;
  danger?: boolean;
  title?: string;
  trailing?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <div className={EVENT_ROW} data-side="left" data-notice title={title}>
      <EventIcon icon={icon} danger={danger} />
      <p className={EVENT_TEXT}>
        <EventLabel label={tag} danger={danger} />
        {children}
      </p>
      {trailing && <div className="flex shrink-0 items-center gap-1">{trailing}</div>}
    </div>
  );
}

function CollapsibleEvent({
  icon,
  tag,
  text,
  event,
  className,
  notice = false,
  children,
}: {
  icon: Icon;
  tag: string;
  text: string;
  event: string;
  className: string;
  notice?: boolean;
  children: React.ReactNode | null;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Collapsible open={open} onOpenChange={setOpen} className={cn("min-w-0 overflow-hidden rounded-sm", className)} data-side="left" data-notice={notice || undefined} data-event={event}>
      <CollapsibleTrigger aria-label={text} className={cn(EVENT_ROW, EVENT_TRIGGER, open && "items-start")} disabled={children === null}>
        <EventIcon icon={icon} />
        <span className={open ? "min-w-0 text-muted-foreground [overflow-wrap:anywhere]" : EVENT_TEXT} title={open ? undefined : text}>
          <EventLabel label={tag} />
          {text}
        </span>
      </CollapsibleTrigger>
      {children !== null && <CollapsibleContent className="pt-1 pr-1 pb-1 pl-5.5 text-xs leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">{children}</CollapsibleContent>}
    </Collapsible>
  );
}

function TriggerFire({ text, name }: { text: string; name: string }) {
  const match = /^【([^】]*)】([^\n]*)([\s\S]*)$/.exec(text);
  const headline = match?.[2]?.trim() ?? "";
  // Runs stored before triggers existed keep their whole title, with the planned time, inside the brackets.
  const title = match === null ? name : headline === "" ? match[1]! : `${name} ${headline}`;
  const body = (match?.[3] ?? text).trim();
  return (
    <CollapsibleEvent icon={Clock} tag="Trigger" text={title} event="trigger.fire" className="mt-2">
      {body === "" ? null : <p className="whitespace-pre-wrap">{body}</p>}
    </CollapsibleEvent>
  );
}

function wakeupTag({ source, subject, ref }: Extract<SystemMessageMeta, { event: "pm.wakeup" }>): string {
  if (source === "router") return "Router";
  // Notices written before watches became triggers stay in the chat history.
  if (ref.startsWith("watch-settled:")) return "Watch";
  if (subject?.kind === "pm.agenda" && subject.trigger === "overdue") return "Reminder";
  return "Task graph";
}

function WakeupNotice({ text, tag, inTurn }: { text: string; tag: string; inTurn: boolean }) {
  const match = /^【([^】]*)】\s*([\s\S]*)$/.exec(text);
  const title = match?.[1] ?? text;
  const body = (match?.[2] ?? "").trim();
  return (
    <CollapsibleEvent icon={Bell} tag={tag} text={title} event="pm.wakeup" className={inTurn ? "" : "mt-2"}>
      {body === "" ? null : <p className="whitespace-pre-wrap">{body}</p>}
    </CollapsibleEvent>
  );
}

function SessionRenewed({ text, handover }: { text: string; handover: string }) {
  const body = handover.trim();
  return (
    <CollapsibleEvent icon={RefreshCw} tag="Session" text={text} event="session.renewed" className="mt-2" notice>
      {body === "" ? null : (
        <div data-handover>
          <Markdown text={body} />
        </div>
      )}
    </CollapsibleEvent>
  );
}

function SystemNoticeRow({
  message,
  actions,
  revertedChanges,
}: {
  message: Message;
  actions: MessageActions;
  revertedChanges?: ReadonlySet<PersonaChangeId>;
}) {
  const event = systemEventOf(message);
  const summary = describeSystemEvent(message, message.sessionId == null ? undefined : actions.vendorOf?.(message.conversationId, message.sessionId));
  const trailing =
    event?.event === "persona.changed" ? (
      <RevertButton changeId={event.personaChangeId} reverted={revertedChanges?.has(event.personaChangeId)} onRevert={actions.onRevertPersona} />
    ) : undefined;
  return (
    <EventRow icon={EVENT_ICONS[summary.icon]} tag={summary.tag} danger={summary.tone === "danger"} title={summary.rawTitle ?? summary.text} trailing={trailing}>
      {summary.text}
    </EventRow>
  );
}

function WorkerNoticeRow({ line, onOpen }: { line: WorkerMessageMeta; onOpen: MessageActions["onOpenWorker"] }) {
  const { title, state, detail } = workerLineParts(line);
  const icon = WORKER_NOTICE_ICONS[line.event] ?? Info;
  return (
    <div data-side="left" data-notice>
      <button
        type="button"
        aria-label={[title, state, detail].filter((part) => part !== "").join(" ")}
        className={cn(EVENT_ROW, "touch-target", EVENT_TRIGGER)}
        onClick={() => onOpen(line.workerConversationId)}
      >
        <EventIcon icon={icon} />
        <span className={EVENT_TEXT}>
          <EventLabel label={title} />
          {state}
          {detail !== "" && <span className="ml-2">{detail}</span>}
        </span>
      </button>
    </div>
  );
}

function SystemNotice({
  message,
  actions,
  revertedChanges,
  inTurn = false,
}: {
  message: Message;
  actions: MessageActions;
  revertedChanges?: ReadonlySet<PersonaChangeId>;
  inTurn?: boolean;
}) {
  const event = systemEventOf(message);
  const text = systemNoticeText(message);
  if (event?.event === "trigger.fire") return <TriggerFire text={text} name={event.name} />;
  if (event?.event === "pm.wakeup") return <WakeupNotice text={text} tag={wakeupTag(event)} inTurn={inTurn} />;
  if (event?.event === "session.renewed") return <SessionRenewed text={text} handover={message.text} />;
  return (
    <EventStripShell inTurn={inTurn}>
      <SystemNoticeRow message={message} actions={actions} revertedChanges={revertedChanges} />
    </EventStripShell>
  );
}

export const EventGroupView = memo(
  function EventGroupView({
    messages,
    actions,
    revertedChanges,
  }: {
    messages: readonly Message[];
    actions: MessageActions;
    revertedChanges?: ReadonlySet<PersonaChangeId>;
  }) {
    return (
      <EventStripShell grouped>
        {messages.map((message) => {
          const workerLine = workerEventOf(message);
          if (workerLine !== null) return <WorkerNoticeRow key={message.id} line={workerLine} onOpen={actions.onOpenWorker} />;
          return <SystemNoticeRow key={message.id} message={message} actions={actions} revertedChanges={revertedChanges} />;
        })}
      </EventStripShell>
    );
  },
  (prev, next) =>
    sameList(prev.messages, next.messages) &&
    prev.actions === next.actions &&
    prev.revertedChanges === next.revertedChanges,
);

function WorkerItem({
  line,
  look,
  createdAt,
  head,
  actions,
}: {
  line: WorkerMessageMeta;
  look: SlimeLook;
  createdAt: number;
  head: boolean;
  actions: MessageActions;
}) {
  const onOpen = actions.onOpenWorker;
  if (line.event === "side_chat_returned" || line.event === "report" || line.event === "turn_failed" || line.event === "worktree_failed") {
    return (
      <ThreadCard
        line={line}
        look={look}
        open={actions.openWorkerId === line.workerConversationId}
        createdAt={createdAt}
        vendor={actions.vendorOf?.(line.workerConversationId)}
        joined={!head}
        onOpen={onOpen}
      />
    );
  }
  return (
    <EventStripShell>
      <WorkerNoticeRow line={line} onOpen={onOpen} />
    </EventStripShell>
  );
}

function TurnNotice({ message, identity, actions, revertedChanges }: {
  message: Message;
  identity: AgentIdentity;
  actions: MessageActions;
  revertedChanges: ReadonlySet<PersonaChangeId>;
}) {
  if (message.sender === "user") return <UserBubble message={message} actions={actions} />;
  if (message.sender === "pm") return <LongBrief><AgentText message={message} highlighted={false} /></LongBrief>;
  const line = workerEventOf(message);
  return line === null
    ? <SystemNotice message={message} actions={actions} revertedChanges={revertedChanges} inTurn />
    : <WorkerItem line={line} look={identity.look} createdAt={message.createdAt} head={false} actions={actions} />;
}

export const MessageBubble = memo(
  function MessageBubble({
    message,
    identity,
    head,
    actions,
    highlighted = false,
    revertedChanges,
  }: {
    message: Message;
    identity: AgentIdentity;
    head: boolean;
    actions: MessageActions;
    highlighted?: boolean;
    revertedChanges?: ReadonlySet<PersonaChangeId>;
  }) {
    const workerLine = workerEventOf(message);
    if (workerLine) return <WorkerItem line={workerLine} look={identity.look} createdAt={message.createdAt} head={head} actions={actions} />;
    if (message.sender === "system") return <SystemNotice message={message} actions={actions} revertedChanges={revertedChanges} />;
    if (message.sender === "user") return <UserBubble message={message} actions={actions} />;
    return (
      <div className={cn("flex flex-col", head ? "mt-6 [[data-list-head]>&]:mt-2" : "mt-2.5")} data-side="left" data-head={head}>
        {head && <AgentHead identity={identity} />}
        <LongBrief>
          <AgentText message={message} highlighted={highlighted} onAnswerAsk={actions.onAnswerAsk} />
        </LongBrief>
      </div>
    );
  },
  (prev, next) =>
    prev.message === next.message &&
    sameIdentity(prev.identity, next.identity) &&
    prev.head === next.head &&
    prev.actions === next.actions &&
    prev.highlighted === next.highlighted &&
    prev.revertedChanges === next.revertedChanges,
);

const BRIEF_SLACK_LINES = 2;
const BRIEF_FALLBACK_LINES = 8;

function LongBrief({ children }: { children: React.ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [overflowing, setOverflowing] = useState(false);
  const id = useId();
  useLayoutEffect(() => {
    const box = ref.current;
    if (box === null || expanded) return;
    const measure = () => {
      const style = getComputedStyle(box);
      const lineHeight = Number.parseFloat(style.lineHeight) || 1.65 * (Number.parseFloat(style.fontSize) || 16);
      const lines = Number.parseInt(style.getPropertyValue("--brief-lines"), 10) || BRIEF_FALLBACK_LINES;
      const slack = lines <= 2 ? 0.5 : BRIEF_SLACK_LINES;
      setOverflowing(box.scrollHeight > (lines + slack) * lineHeight);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(box);
    if (box.firstElementChild !== null) observer.observe(box.firstElementChild);
    return () => observer.disconnect();
  }, [expanded]);
  return (
    <div className="flex min-w-0 flex-col items-start gap-1">
      <div ref={ref} id={id} data-brief data-overflowing={overflowing && !expanded ? "" : undefined} className={cn("w-full min-w-0", overflowing && !expanded && "brief-clamp")}>
        {children}
      </div>
      {overflowing && (
        <button type="button" aria-expanded={expanded} aria-controls={id} className={cn(TEXT_BUTTON, "text-minor text-muted-foreground")} onClick={() => setExpanded((v) => !v)}>
          {expanded ? "Show less" : "Show more"}
        </button>
      )}
    </div>
  );
}

function UserBubble({ message, actions }: { message: Message; actions: MessageActions }) {
  const attachments = attachmentsOf(message);
  const workerPick = workerPickOf(message);
  const rewound = isRewoundMessage(message);
  const failed = message.status === "failed";
  const delivered = message.meta?.deliveryConfirmed === true;
  const failure = failed && message.failureReason ? describeFailure(message.failureReason, { vendor: message.sessionId == null ? undefined : actions.vendorOf?.(message.conversationId, message.sessionId) }) : null;
  const phase = actions.retry[message.id];
  const resume = failure !== null && switchableFailure(failure.kind) && actions.resume?.spent(message.id) === false ? actions.resume : null;
  const retry = (vendor?: AgentVendor) => actions.onRetryMessage(message.id, vendor);
  return (
    <article className="mt-6 flex flex-col items-end [[data-list-head]>&]:mt-2" data-side="right" data-status={message.status ?? undefined} title={formatTime(message.createdAt)}>
      <SentBody
        unsent={
          failed && !delivered ? (
            <UnsentMark reason={failure?.text} raw={failure?.raw} retrying={phase === "retrying"} retryFailed={phase === "error"} resume={resume} onRetry={retry} />
          ) : null
        }
      >
        {workerPick !== null && !rewound && <WorkerPickTag pick={workerPick} className={PICK_TAG} />}
        {!rewound && (message.text !== "" || attachments.length === 0) && (
          <div
            data-bubble
            className={cn(
              BUBBLE,
              "max-w-[80%] whitespace-pre-wrap [overflow-wrap:anywhere]",
              message.status === "cancelled"
                ? "bg-disabled text-muted-foreground"
                : "bg-bubble-me text-bubble-me-foreground",
            )}
          >
            {message.text}
          </div>
        )}
        <AttachmentList attachments={attachments} muted={rewound} />
      </SentBody>
      {failed && delivered && (
        <RetryMenu verb="Retry" context={resume} align="end" onPick={retry}>
          <button type="button" className={RESUME_KEY} title={[failure?.text, failure?.raw].filter(Boolean).join("\n")} disabled={phase === "retrying"}>
            {phase === "retrying" ? "Retrying…" : phase === "error" ? "Retry failed. Try again" : "Failed. Retry"}
          </button>
        </RetryMenu>
      )}
    </article>
  );
}

const PICK_TAG = "mb-1.5 w-fit";

export function SentBody({ unsent, children }: { unsent: React.ReactNode; children: React.ReactNode }) {
  if (!unsent) return children;
  return (
    <div className="flex w-full items-center justify-end gap-2">
      {unsent}
      <div className="flex max-w-[80%] min-w-0 flex-col items-end [&>[data-bubble]]:max-w-full">{children}</div>
    </div>
  );
}

const UNSENT_DOT_BASE = "flex size-5 shrink-0 items-center justify-center text-xs leading-none font-semibold";
const UNSENT_LABEL = "Not sent";

export function UnsentMark({
  reason,
  raw,
  onRetry,
  resume = null,
  retrying = false,
  retryFailed = false,
}: {
  reason?: string | undefined;
  raw?: string | undefined;
  onRetry?: (vendor?: AgentVendor) => void;
  resume?: ResumeContext | null;
  retrying?: boolean;
  retryFailed?: boolean;
}) {
  const detail = [retryFailed ? "Resend failed" : null, reason].filter(Boolean).join("; ");
  const rawLine = raw && raw !== reason ? `\n${raw}` : "";
  const mark = (
    <span
      className={cn(
        UNSENT_DOT_BASE,
        retrying
          ? "border border-disabled-border bg-disabled text-disabled-foreground"
          : "border border-danger-line bg-danger-soft text-danger group-hover:bg-danger-hover group-active:bg-danger-press",
      )}
      aria-hidden="true"
    >
      !
    </span>
  );
  if (!onRetry) {
    const label = detail ? `${UNSENT_LABEL}: ${detail}` : UNSENT_LABEL;
    return (
      <span role="img" aria-label={label} title={label + rawLine} data-unsent className="flex shrink-0">
        {mark}
      </span>
    );
  }
  const label = `${UNSENT_LABEL}. Click to resend`;
  return (
    <RetryMenu verb="Retry" context={resume} align="end" onPick={onRetry}>
      <button
        type="button"
        aria-label={label}
        title={(detail ? `${UNSENT_LABEL}: ${detail}. Click to resend` : label) + rawLine}
        aria-busy={retrying || undefined}
        disabled={retrying}
        data-unsent
        className="group touch-target flex shrink-0 cursor-pointer focus-visible:outline-2 focus-visible:outline-border-focus disabled:cursor-default"
      >
        {mark}
      </button>
    </RetryMenu>
  );
}

export function PendingBubble({ pending, onRetry }: { pending: PendingMessage; onRetry: (clientId: string) => void }) {
  const failed = pending.phase === "failed";
  const filesGone = failed && pending.failure === "attachments_missing";
  const reason = failed && pending.failure === "rejected" ? pending.reason : undefined;
  const noRetry = filesGone || reason !== undefined;
  const reasonText = filesGone ? "Files are gone. Add them again" : reason !== undefined ? errorLine(reason) : undefined;
  const reasonRaw = reason !== undefined ? errorTitle(reason) : undefined;
  return (
    <article className="mt-6 flex flex-col items-end [[data-list-head]>&]:mt-2" data-side="right" data-status={failed ? "send_failed" : "queued"}>
      <SentBody unsent={failed ? <UnsentMark reason={reasonText} raw={reasonRaw} {...(noRetry ? {} : { onRetry: () => onRetry(pending.clientId) })} /> : null}>
        {pending.workerPick && <WorkerPickTag pick={pending.workerPick} className={PICK_TAG} />}
        {(pending.text !== "" || pending.attachments.length === 0) && (
          <div data-bubble className={cn(BUBBLE, "max-w-[80%] bg-bubble-me whitespace-pre-wrap text-bubble-me-foreground [overflow-wrap:anywhere]")}>
            {pending.text}
          </div>
        )}
        <AttachmentList attachments={pending.attachments} />
      </SentBody>
    </article>
  );
}

export function EmptyConversation({ identity }: { identity?: AgentIdentity }) {
  return (
    <div className="m-auto flex flex-col items-center gap-3 py-10 text-center" data-empty>
      {identity && <Avatar look={identity.look} size={120} neutral={identity.neutral} />}
      <div className="flex flex-col items-center gap-0.5">
        {identity && <div className="text-title font-semibold">{identity.name}</div>}
        <div className={SECONDARY}>No messages yet</div>
      </div>
    </div>
  );
}

export { displayText } from "./Markdown.tsx";
