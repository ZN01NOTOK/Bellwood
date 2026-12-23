import { memo } from "react";
import { isBlankAgentTextMessage, sanitizeAgentText } from "../../../../shared/index.ts";
import type { Message, MessageId } from "../../../../shared/index.ts";
import type { TurnSummary } from "../../../../shared/turn.ts";
import { workedForMsOf } from "../../../selectors.ts";
import type { TurnItem } from "../../../selectors.ts";
import { isWorkerCard } from "../../../system-events.ts";
import { resolveTurnProgressView, turnProgress } from "../../../turn-progress.ts";
import type { StreamSource } from "../../../useStreamedBlocks.ts";
import { Notice } from "./Notices.tsx";
import { OwnMessage } from "./Own.tsx";
import { TurnWork } from "./Process.tsx";
import { GrowingReply } from "./Reply.tsx";
import type { RunningLine } from "./running-line.ts";
import { Said } from "./Said.tsx";

export interface LiveTurn {
  readonly line: RunningLine | null;
  readonly stream: StreamSource | undefined;
  /** The text so far from a computer that does not stream it. */
  readonly legacy: string | null;
}

export interface TurnProps {
  readonly turn: Pick<TurnItem, "key" | "work" | "checklists" | "parts" | "startedAt" | "endedAt" | "turnId" | "durationMs">;
  readonly summary: TurnSummary | undefined;
  readonly live: LiveTurn | null;
  readonly hasReports: boolean;
}

const isSame = <T,>(a: readonly T[], b: readonly T[]): boolean => a === b || (a.length === b.length && a.every((item, i) => item === b[i]));

const isSameTurn = (a: TurnProps, b: TurnProps): boolean =>
  a.live === b.live && a.hasReports === b.hasReports && a.turn.key === b.turn.key && a.turn.startedAt === b.turn.startedAt && a.turn.endedAt === b.turn.endedAt &&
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

/** What the agent said in one piece of work, and the last message of it, which has the line under the reply. */
function replyOf(parts: readonly Message[]): { readonly lastId: MessageId; readonly text: string } | null {
  const said = parts.filter((part) => part.sender === "agent" && !isBlankAgentTextMessage(part) && part.text.trim() !== "");
  return said.length === 0 ? null : { lastId: said.at(-1)!.id, text: said.map(({ text }) => sanitizeAgentText(text)).join("\n\n") };
}

/** One piece of work: what the agent said, what came in meanwhile, and how the work went. */
export const Turn = memo(function Turn({ turn, summary, live, hasReports }: TurnProps) {
  const workedForMs = workedForMsOf(turn);
  const isTracked = turn.turnId !== null;
  const isRunning = isTracked ? workedForMs === null : live !== null && (live.line !== null || live.legacy !== null);
  const view = resolveTurnProgressView({
    progress: turnProgress(turn.work, turn.checklists),
    running: isRunning,
    hasStatus: live !== null && live.line !== null,
    workedForMs,
    showDuration: isTracked,
  });
  const reply = isRunning ? null : replyOf(turn.parts);
  const line = live?.line ?? null;
  const steps = view.kind === "running" ? view.steps : null;
  const hasWork = view.kind === "running" ? steps !== null || line !== null : view.kind !== "hidden" || reply !== null;
  const work = hasWork ? <TurnWork id={turn.key} view={view} line={line} isStopped={summary?.outcome === "interrupted" || summary?.outcome === "failed"} failure={summary?.failureReason ?? null} copy={reply?.text} /> : null;
  return (
    <div className="nc-parts">
      {partsTogether(turn.parts).map((group) => (
        <div key={group[0]!.id} className={isWorkerCard(group[0]!) ? "nc-workers" : "contents"}>
          {group.map((message) =>
            message.sender === "agent" || message.sender === "pm" ? <Said key={message.id} message={message} hasReports={hasReports} foot={message.id === reply?.lastId ? work : undefined} />
            : message.sender === "user" ? <OwnMessage key={message.id} message={message} />
            : <Notice key={message.id} message={message} />,
          )}
        </div>
      ))}
      {live?.stream ? (
        <GrowingReply source={live.stream} legacy={live.legacy} work={reply === null ? work : null} isClose={steps === null} isAfterText={turn.parts.at(-1)?.sender === "agent"} />
      ) : reply === null && work}
    </div>
  );
}, isSameTurn);
