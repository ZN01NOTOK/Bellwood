import { memo } from "react";
import type { TurnSummary } from "../../../../shared/turn.ts";
import { isWorkerCard } from "../../../system-events.ts";
import type { DisplayRow } from "../../../system-events.ts";
import { Notice } from "./Notices.tsx";
import { OwnMessage } from "./Own.tsx";
import { Said } from "./Said.tsx";
import { Turn } from "./Turn.tsx";
import type { TurnProps } from "./Turn.tsx";

/** One row of the log. */
export const LogRow = memo(function LogRow({ row, summary, live, playing, hasReports, isUnanswered }: Pick<TurnProps, "live" | "playing"> & {
  row: DisplayRow;
  summary: TurnSummary | undefined;
  hasReports: boolean;
  isUnanswered: boolean;
}) {
  if (row.kind === "turn") return <Turn turn={row} summary={summary} live={live} playing={playing} hasReports={hasReports} />;
  if (row.kind === "event_group") return <div className="flex flex-col gap-1">{row.messages.map((message) => <Notice key={message.id} message={message} />)}</div>;
  const { message } = row;
  if (message.sender === "user") return <OwnMessage message={message} isUnanswered={isUnanswered} />;
  if (message.sender === "agent" || message.sender === "pm") return <Said message={message} hasReports={hasReports} />;
  return isWorkerCard(message) ? <div className="nc-worker"><Notice message={message} /></div> : <Notice message={message} />;
});
