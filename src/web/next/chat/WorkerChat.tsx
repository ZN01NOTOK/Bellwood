import { useMemo, useRef } from "react";
import { sessionOf } from "../../../shared/reminders.ts";
import { useLiveRead } from "../../data-view.ts";
import { workerOutcomesOf, workerPhaseOf } from "../../selectors.ts";
import type { WorkerOutcome } from "../../selectors.ts";
import { STEP_TEXT } from "../../step-labels.ts";
import { QuietLine } from "../../ui/row.tsx";
import type { ChatTarget } from "../chat-place.ts";
import type { ChatInputProps } from "./box/ChatInput.tsx";
import { ChatBox } from "./ChatBox.tsx";
import type { ChatLogProps } from "./ChatLog.tsx";
import { ChatMessages } from "./ChatMessages.tsx";
import { ClearedChat } from "./messages/Cleared.tsx";
import { StoppedLine } from "./messages/Process.tsx";
import { PanelChat } from "./PanelChat.tsx";
import { unshownFailureOf } from "./worker-end.ts";

const NO_OUTCOMES: readonly WorkerOutcome[] = [];

export interface WorkerChatProps extends Pick<ChatLogProps, "focus" | "onFocusDone" | "onOpenWorker" | "onOpenFile">, Pick<ChatInputProps, "notice" | "onOpenReports"> {
  readonly target: ChatTarget;
}

export function WorkerChat({ target, notice, onOpenReports, focus, onFocusDone, onOpenWorker, onOpenFile }: WorkerChatProps) {
  const { device, conversationId: id } = target;
  const zone = useRef<HTMLDivElement>(null);
  const view = useLiveRead(device, (state) => state?.conversations[id]);
  const outcomes = useLiveRead(device, (state) => (state ? workerOutcomesOf(state, id) : NO_OUTCOMES));
  const session = useLiveRead(device, (state) => (state ? sessionOf(state, id) : null));
  const preparing = useLiveRead(device, (state) => state && workerPhaseOf(state, id) === "preparing");
  // A queued task can precede the first session status.
  const setup = preparing && (!session || session.activity === "idle");
  const failure = useMemo(() => (view ? unshownFailureOf(view, outcomes.at(-1) ?? null, session) : null), [view, outcomes, session]);
  return (
    <PanelChat zone={zone} box={<ChatBox target={target} place="panel" autoFocus dropZone={zone} notice={notice} onOpenReports={onOpenReports} />}>
      {view?.conversation.purgedAt !== undefined ? (
        <ClearedChat key={`${device}:${id}`} device={device} outcomes={outcomes} />
      ) : (
        <ChatMessages
          target={target}
          place="panel"
          name="Worker"
          end={setup ? <QuietLine working>{STEP_TEXT.preparing}</QuietLine> : failure === null ? null : <StoppedLine id={`worker:${outcomes.at(-1)?.id}`} reason={failure} />}
          focus={focus}
          onFocusDone={onFocusDone}
          onOpenWorker={onOpenWorker}
          onOpenFile={onOpenFile}
        />
      )}
    </PanelChat>
  );
}
