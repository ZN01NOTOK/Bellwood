import { ROUTER_ENTRY_ID } from "../../../use-router-place.ts";
import { useReportedSource } from "../../../reference-text.ts";
import type { WorkReferenceContext } from "../../../../shared/work-references.ts";
import { memo, useCallback, useMemo } from "react";
import { needsRouterSelection, sanitizeAgentText } from "../../../../shared/index.ts";
import type { RouterCommandRecord } from "../../../../shared/index.ts";
import { describeFailure } from "../../../../shared/errors.ts";
import { describeStep, STEP_TEXT } from "../../../../shared/step-labels.ts";
import { DeviceScopeOf, useClient } from "../../../device-scope.tsx";
import type { DeviceKey } from "../../../devices.ts";
import type { ReplyKey } from "../../../reply-play/run.ts";
import { errorLine, errorTitle } from "../../../format.ts";
import type { ErrorLike } from "../../../format.ts";
import { useForwardReply } from "../../../forward-reply.ts";
import { useWhileFree } from "../../../use-list-hold.ts";
import { canRetryCommand } from "../../../router-stream.ts";
import type { RouterTurnDestination, RouterTurnEntry } from "../../../router-stream.ts";
import { retryStateOf } from "../../../router-commands.ts";
import { TargetButton } from "../../../ui/button.tsx";
import { TargetOwnMessage, TargetReply, TargetReplyFoot } from "../../../ui/prose.tsx";
import { GroupTitle, QuietLine, Row } from "../../../ui/row.tsx";
import { useOpened } from "../messages/chat-acts.ts";
import { CopyText } from "../messages/CopyText.tsx";
import { MessageFiles } from "../messages/Files.tsx";
import { attachedFiles } from "../messages/files.ts";
import { OutgoingMessage } from "../messages/Own.tsx";
import { useArrival, useRun } from "../messages/playing.ts";
import { RawFailure, StoppedLine } from "../messages/Process.tsx";
import { ReplyText } from "../messages/Reply.tsx";
import { replyPartsOf } from "../messages/reply-parts.ts";
import { Revealed } from "../messages/Revealed.tsx";
import { Said } from "../messages/Said.tsx";
import { EntryActs } from "./EntryActs.tsx";
import { pendingOf } from "./pending.ts";
import type { RouterActs } from "./router-acts.ts";

/** What the reader asked Router. It is an outline until it has arrived. */
export function Asked({ entry }: { entry: RouterTurnEntry }) {
  const client = useClient();
  const files = useMemo(() => attachedFiles(entry.attachments, client.url), [entry.attachments, client]);
  if (entry.command === null) return <OutgoingMessage pending={pendingOf(entry)} />;
  return (
    <div className="flex flex-col gap-2">
      <MessageFiles source={entry.clientId} files={files} end />
      {(entry.inputText !== "" || files.length === 0) && (
        <TargetOwnMessage>{entry.inputText}</TargetOwnMessage>
      )}
    </div>
  );
}

/** Where Router took it. It opens that project or that Worker. */
export function SentTo({ to, acts }: { to: RouterTurnDestination; acts: RouterActs }) {
  const { deviceKey, conversationId, worker, opLabel } = to;
  const open = worker ? acts.onOpenWorker : acts.onOpenConversation;
  return <Row name={acts.destination(to)} end={opLabel ?? undefined} onClick={() => open(deviceKey, conversationId)} />;
}

/** What Router said. It appears evenly if it came while the reader waited for it. */
export function RouterReply({ playKey, text, context }: { playKey: ReplyKey; text: string; context?: WorkReferenceContext }) {
  const run = useRun(playKey, [text]);
  const active = run && run.parts.join("") !== text ? undefined : context;
  const draw = useCallback((part: string) => <ReplyText context={active} text={part} />, [active]);
  return run ? <Revealed run={run} isMessage draw={draw} /> : <ReplyText context={context} text={text} />;
}

/** Stands close under a reply: that it is still being written, then its Copy in the same place. */
export function ReplyEnd({ copy, isPlaying }: { copy: string; isPlaying: boolean }) {
  return <TargetReplyFoot>{isPlaying ? <QuietLine working>{STEP_TEXT.text}</QuietLine> : <CopyText text={copy} />}</TargetReplyFoot>;
}

/** What the project said to a message that went straight to it. */
export function ProjectReply({ to, acts, held }: { held: boolean; to: RouterTurnDestination; acts: RouterActs }) {
  const latest = useForwardReply(to, acts.storeForDevice, acts.clientForDevice(to.deviceKey));
  const state = useWhileFree(latest, held);
  const reply = "reply" in state ? state.reply : null;
  const source = useReportedSource(to.deviceKey, { ...to, createdAt: reply?.createdAt ?? 0 });
  const playKey = `${to.deviceKey}:${reply?.id}`;
  const awaited = state.kind === "unknown" ? null : state.kind === "waiting";
  const isPlaying = useArrival(playKey, reply && replyPartsOf(reply, false).join("\n\n"), awaited, reply, state.replay);
  if (state.kind === "silent" || state.kind === "unknown") return null;
  const failure = state.kind === "ended" && state.status === "failed" ? describeFailure(state.reason ?? "", { vendor: state.vendor }) : null;
  return (
    <section>
      <div className="nc-title"><GroupTitle flush name={acts.destination(to)} onOpen={() => acts.onOpenConversation(to.deviceKey, to.conversationId)} /></div>
      {state.kind === "waiting" ? <QuietLine working>{describeStep(null)}</QuietLine>
      : state.kind === "ended" ? <StoppedLine id={`forward:${to.key}:${to.forwardMessageId}`} reason={failure ? failure.raw || failure.text : ""} />
      : (
        <DeviceScopeOf deviceKey={to.deviceKey}>
          <EntryActs device={to.deviceKey} pmId={to.pmId} conversationId={to.conversationId}>
            <TargetReply><div className="nc-parts">
              <Said referenceSource={reply?.conversationId === to.conversationId ? source : null} message={state.reply} playKey={playKey} foot={<ReplyEnd copy={state.reply.text} isPlaying={false} />} />
              {isPlaying && <div className="nc-near"><ReplyEnd copy="" isPlaying /></div>}
            </div></TargetReply>
          </EntryActs>
        </DeviceScopeOf>
      )}
    </section>
  );
}

/** That Router did not finish, what it wrote about that, and the way to try again. */
export function RouterFailure({ command, retryError, onRetry }: { command: RouterCommandRecord; retryError: ErrorLike | undefined; onRetry: (() => void) | undefined }) {
  const [isOpen, toggle] = useOpened(`router:${command.id}:failure`);
  const wasSent = command.dispatched?.some(({ ok }) => ok) ?? false;
  const text = needsRouterSelection(command.plan, command.inputText) ? "Not sent. Type @ and choose a project"
    : command.plan?.retryOps?.length ? "Delivery unconfirmed. Check the original project"
    : retryError !== undefined ? "Couldn’t try again" : wasSent ? "Router didn’t reach everyone" : "Router couldn’t finish this";
  const parts = retryError !== undefined ? [errorLine(retryError), errorTitle(retryError)] : [command.error, command.plan?.errorRaw];
  const raw = [...new Set(parts.filter(Boolean))].join("\n");
  return (
    <div>
      <div className="flex items-center gap-2">
        <div className="flex min-w-0"><QuietLine {...(raw ? { onOpen: toggle, expanded: isOpen } : {})}>{text}</QuietLine></div>
        {onRetry && <TargetButton size="small" onClick={onRetry}>Try again</TargetButton>}
      </div>
      {raw && isOpen && <RawFailure text={raw} />}
    </div>
  );
}

/** One thing that the reader asked Router, where it went and what came back. */
export const RouterTurn = memo(function RouterTurn({ entry, host, acts, held }: { held: boolean; entry: RouterTurnEntry; host: DeviceKey; acts: RouterActs }) {
  const { command, destinations, live } = entry;
  const { retryPending, retryError } = retryStateOf(entry, acts.retries);
  const status = retryPending ? "planning" : entry.status;
  const plan = command?.plan ?? null;
  const reply = sanitizeAgentText(plan?.reply ?? "");
  const context = useMemo(() => status === "planning" || !plan?.referenceVersion ? undefined
    : { referenceVersion: plan.referenceVersion, referenceSources: plan.referenceSources }, [status, plan]);
  const hasReply = reply.trim() !== "" && !(plan?.track === "A" && status === "dispatched");
  const playKey = `router:${command?.id}`;
  const isPlaying = useArrival(playKey, hasReply ? reply : null, status === "planning", command);
  const hasEnd = hasReply && (isPlaying || (status !== "planning" && status !== "failed"));
  return (
    <EntryActs device={host} pmId={null} uploads>
      <div className="nc-parts" id={ROUTER_ENTRY_ID + entry.key}>
        <Asked entry={entry} />
        {destinations.length > 0 && <div className="nc-workers">{destinations.map((to) => <SentTo key={to.key} to={to} acts={acts} />)}</div>}
        {(hasReply || plan?.replyTruncated === true) && (
          <TargetReply><div className="nc-parts">
            {hasReply && <RouterReply context={context} playKey={playKey} text={reply} />}
            {plan?.replyTruncated === true && <QuietLine>Only the start of this reply was kept</QuietLine>}
            {hasEnd && <div className="nc-near"><ReplyEnd copy={reply} isPlaying={isPlaying} /></div>}
          </div></TargetReply>
        )}
        {status === "planning" && !isPlaying && <QuietLine working>{describeStep(null)}</QuietLine>}
        {status === "failed" && command && (
          <RouterFailure command={command} retryError={retryError} onRetry={live && canRetryCommand(command) ? () => acts.onRetry(command) : undefined} />
        )}
        {destinations.map((to) => to.forwardMessageId !== null && <ProjectReply key={`${to.key}:${to.forwardMessageId}`} held={held} to={to} acts={acts} />)}
      </div>
    </EntryActs>
  );
});
