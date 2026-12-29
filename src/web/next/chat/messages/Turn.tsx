import { memo, useSyncExternalStore } from "react";
import { isBlankAgentTextMessage, sanitizeAgentText } from "../../../../shared/index.ts";
import type { Message, MessageId } from "../../../../shared/index.ts";
import type { TurnSummary } from "../../../../shared/turn.ts";
import type { ReplyKey } from "../../../reply-play/run.ts";
import { workedForMsOf } from "../../../selectors.ts";
import type { TurnItem } from "../../../selectors.ts";
import { isWorkerCard } from "../../../system-events.ts";
import { desktopTurnProgress, resolveTurnProgressView } from "../../../turn-progress.ts";
import { TargetReply, TargetReplyFoot } from "../../../ui/prose.tsx";
import { partsUntil } from "../log-rows.ts";
import { useChatActs } from "./chat-acts.ts";
import { CopyText } from "./CopyText.tsx";
import { Notice } from "./Notices.tsx";
import { OwnMessage } from "./Own.tsx";
import { WorkDone, WorkNow } from "./Process.tsx";
import { Disclosure, useDisclosure } from "./process-reader.ts";
import { GrowingReply } from "./Reply.tsx";
import type { RunningLine } from "./running-line.ts";
import { Said } from "./Said.tsx";

export interface TurnProps {
  readonly turn: Pick<TurnItem, "key" | "work" | "checklists" | "parts" | "startedAt" | "endedAt" | "turnId" | "durationMs">;
  readonly summary: TurnSummary | undefined;
  /** This turn has what runs now under it. The line is null while the session says nothing. */
  readonly live: { readonly line: RunningLine | null } | null;
  /** The message of this turn that still plays. The work counts as running until it has. */
  readonly playing: ReplyKey | null;
  readonly hasReports: boolean;
}

const isSame = <T,>(a: readonly T[], b: readonly T[]): boolean => a === b || (a.length === b.length && a.every((item, i) => item === b[i]));

const isSameTurn = (a: TurnProps, b: TurnProps): boolean =>
  (a.live === null) === (b.live === null) && a.live?.line === b.live?.line && a.playing === b.playing && a.hasReports === b.hasReports && a.turn.key === b.turn.key && a.turn.startedAt === b.turn.startedAt && a.turn.endedAt === b.turn.endedAt &&
  a.turn.durationMs === b.turn.durationMs && a.summary?.outcome === b.summary?.outcome && a.summary?.failureReason === b.summary?.failureReason &&
  isSame(a.turn.work, b.turn.work) && isSame(a.turn.checklists, b.turn.checklists) && isSame(a.turn.parts, b.turn.parts);

/** Rows of Workers that follow each other stand together. */
function partsTogether(parts: readonly Message[]): Message[][] {
  const groups: Message[][] = [];
  for (const part of parts) {
    const last = groups.at(-1);
    if (last && isWorkerCard(part) && isWorkerCard(last[0]!)) last.push(part);
    else groups.push([part]);
  }
  return groups;
}

const isSaid = (part: Message | undefined): boolean => part?.sender === "agent" || part?.sender === "pm";

/** What the agent said in one piece of work, and the last message of it, which has the Copy of the whole reply under it. */
function replyOf(parts: readonly Message[]): { readonly lastId: MessageId; readonly text: string } | null {
  const said = parts.filter((part) => part.sender === "agent" && !isBlankAgentTextMessage(part) && part.text.trim() !== "");
  return said.length === 0 ? null : { lastId: said.at(-1)!.id, text: said.map(({ text }) => sanitizeAgentText(text)).join("\n\n") };
}

/** One piece of work: how long it took once it is over, what the agent said, what came in meanwhile, and what runs now. */
export const Turn = memo(function Turn({ turn, summary, live, playing, hasReports }: TurnProps) {
  const { player } = useChatActs();
  const disclosure = useDisclosure();
  const isWriting = useSyncExternalStore(player.subscribe, () => live !== null && player.snapshot().live !== null);
  const workedForMs = workedForMsOf(turn);
  const isTracked = turn.turnId !== null;
  const isRunning = live !== null || playing !== null || (isTracked && workedForMs === null);
  const line = live?.line ?? null;
  const view = resolveTurnProgressView({ progress: desktopTurnProgress(turn.work, turn.checklists), running: isRunning, hasStatus: line !== null, workedForMs, showDuration: isTracked });
  const parts = partsUntil(turn.parts, playing);
  const reply = isRunning ? null : replyOf(parts);
  const isStopped = summary?.outcome === "interrupted" || summary?.outcome === "failed";
  return (
    <Disclosure.Provider value={disclosure}><TargetReply><div className="nc-parts">
      {(view.kind === "ended_summary" || view.kind === "ended_expandable") && <WorkDone id={turn.key} view={view} isStopped={isStopped} failure={summary?.failureReason ?? null} isOverText={isSaid(parts.find((part) => !isBlankAgentTextMessage(part)))} />}
      {partsTogether(parts).map((group) => (
        <div key={group[0]!.id} className={isWorkerCard(group[0]!) ? "nc-workers" : "contents"}>
          {group.map((message) =>
            message.sender === "agent" || message.sender === "pm" ? <Said key={message.id} message={message} hasReports={hasReports} foot={message.id === reply?.lastId ? <TargetReplyFoot><CopyText text={reply.text} /></TargetReplyFoot> : undefined} />
            : message.sender === "user" ? <OwnMessage key={message.id} message={message} />
            : <Notice key={message.id} message={message} />,
          )}
        </div>
      ))}
      {live && <GrowingReply />}
      {view.kind === "running" && <WorkNow id={turn.key} steps={turn.work} view={view} line={line} isUnderText={isWriting || parts.at(-1)?.sender === "agent"} />}
    </div></TargetReply></Disclosure.Provider>
  );
}, isSameTurn);
