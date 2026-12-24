import { memo, useMemo } from "react";
import { sanitizeAgentText } from "../../../../shared/index.ts";
import type { RouterCommandRecord } from "../../../../shared/index.ts";
import { describeFailure } from "../../../../shared/errors.ts";
import { describeStep } from "../../../../shared/step-labels.ts";
import { DeviceScopeOf, useClient } from "../../../device-scope.tsx";
import type { DeviceKey } from "../../../devices.ts";
import { errorLine, errorTitle } from "../../../format.ts";
import type { ErrorLike } from "../../../format.ts";
import { useForwardReply } from "../../../forward-reply.ts";
import { canRetryCommand } from "../../../router-stream.ts";
import type { RouterTurnDestination, RouterTurnEntry } from "../../../router-stream.ts";
import { retryStateOf } from "../../../router-commands.ts";
import { TargetButton } from "../../../ui/button.tsx";
import { TargetOwnMessage } from "../../../ui/prose.tsx";
import { GroupTitle, QuietLine, Row } from "../../../ui/row.tsx";
import { useOpened } from "../messages/chat-acts.ts";
import { CopyText } from "../messages/CopyText.tsx";
import { MessageFiles } from "../messages/Files.tsx";
import { attachedFiles } from "../messages/files.ts";
import { OutgoingMessage } from "../messages/Own.tsx";
import { RawFailure, ReplyFoot, StoppedLine } from "../messages/Process.tsx";
import { ReplyText } from "../messages/Reply.tsx";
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
        <TargetOwnMessage actions={entry.inputText === "" ? undefined : <CopyText text={entry.inputText} />}>{entry.inputText}</TargetOwnMessage>
      )}
    </div>
  );
}

/** Where Router took it. It opens that project or that Worker. */
export function SentTo({ to, acts }: { to: RouterTurnDestination; acts: RouterActs }) {
  const { deviceKey, conversationId, worker, opLabel, deviceName, self } = to;
  const computer = (acts.isFleet || !self) && deviceName !== "" ? deviceName : undefined;
  const open = worker ? acts.onOpenWorker : acts.onOpenConversation;
  return <Row name={worker ? to.name : to.projectName ?? to.name} end={opLabel ?? computer} onClick={() => open(deviceKey, conversationId)} />;
}

/** What the project said to a message that went straight to it. */
export function ProjectReply({ to, acts }: { to: RouterTurnDestination; acts: RouterActs }) {
  const state = useForwardReply(to, acts.storeForDevice, acts.clientForDevice(to.deviceKey));
  if (state.kind === "silent" || state.kind === "unknown") return null;
  const failure = state.kind === "ended" && state.status === "failed" ? describeFailure(state.reason ?? "", { vendor: state.vendor }) : null;
  return (
    <section>
      <div className="nc-title"><GroupTitle flush name={to.projectName ?? to.name} onOpen={() => acts.onOpenConversation(to.deviceKey, to.conversationId)} /></div>
      {state.kind === "waiting" ? <QuietLine working>{describeStep(null)}</QuietLine>
      : state.kind === "ended" ? <StoppedLine id={`forward:${to.key}:${to.forwardMessageId}`} reason={failure ? failure.raw || failure.text : ""} />
      : (
        <DeviceScopeOf deviceKey={to.deviceKey}>
          <EntryActs device={to.deviceKey} pmId={to.pmId} conversationId={to.conversationId}>
            <Said message={state.reply} foot={<ReplyFoot copy={state.reply.text} />} />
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
  const text = retryError !== undefined ? "Couldn’t try again" : wasSent ? "Router didn’t reach everyone" : "Router couldn’t finish this";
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
export const RouterTurn = memo(function RouterTurn({ entry, host, acts }: { entry: RouterTurnEntry; host: DeviceKey; acts: RouterActs }) {
  const { command, destinations, live } = entry;
  const { retryPending, retryError } = retryStateOf(entry, acts.retries);
  const status = retryPending ? "planning" : entry.status;
  const plan = command?.plan ?? null;
  const reply = sanitizeAgentText(plan?.reply ?? "");
  const hasReply = reply.trim() !== "" && !(plan?.track === "A" && status === "dispatched");
  return (
    <EntryActs device={host} pmId={null} uploads>
      <div className="nc-parts">
        <Asked entry={entry} />
        {destinations.length > 0 && <div className="nc-workers">{destinations.map((to) => <SentTo key={to.key} to={to} acts={acts} />)}</div>}
        {hasReply && <ReplyText text={reply} />}
        {plan?.replyTruncated === true && <QuietLine>Only the start of this reply was kept</QuietLine>}
        {hasReply && status !== "planning" && status !== "failed" && <div className="nc-near"><ReplyFoot copy={reply} /></div>}
        {status === "planning" && <QuietLine working>{describeStep(null)}</QuietLine>}
        {status === "failed" && command && (
          <RouterFailure command={command} retryError={retryError} onRetry={live && canRetryCommand(command) ? () => acts.onRetry(command) : undefined} />
        )}
        {destinations.map((to) => to.forwardMessageId !== null && <ProjectReply key={to.key} to={to} acts={acts} />)}
      </div>
    </EntryActs>
  );
});
