import { useMemo } from "react";
import type { SessionState } from "../../../../shared/index.ts";
import { actionStartedAt, hasAgentStatus } from "../../../components/AgentStatus.tsx";
import { formatResetTime } from "../../../format.ts";
import { SECOND_TICK_MS } from "../../../limits.ts";
import { isWaitingForQuota } from "../../../selectors.ts";
import { describeStep, formatDuration, rateLimitedText, STEP_TEXT } from "../../../step-labels.ts";

export interface RunningLine {
  readonly text: string;
  /** False while nothing runs and the work only waits. */
  readonly isWorking: boolean;
  readonly startedAt: number | null;
  /** When a lost connection to the model is tried again. */
  readonly retryAt: number | null;
}

const WRITING: RunningLine = { text: STEP_TEXT.text, isWorking: true, startedAt: null, retryAt: null };
const STOPPING: RunningLine = { ...WRITING, text: STEP_TEXT.stopping };

/** What the line says while the text of work that is over still appears. It counts no more, or it would pass the time that the work took. */
export const lineAfterWork = ({ text }: RunningLine): RunningLine => (text === STOPPING.text ? STOPPING : WRITING);

/** What the agent does now, or null when it does nothing. */
export function runningLineOf(session: SessionState | null): RunningLine | null {
  if (session === null || !hasAgentStatus(session)) return null;
  const line = { isWorking: true, startedAt: actionStartedAt(session), retryAt: null };
  if (isWaitingForQuota(session)) {
    const resetsAt = session.rateLimit?.resetsAt;
    return { ...line, isWorking: false, text: rateLimitedText(resetsAt ? formatResetTime(resetsAt) : null) };
  }
  if (session.activity === "stopping") return STOPPING;
  if (session.activity === "preparing" || session.activity === "background") return { ...line, text: STEP_TEXT[session.activity] };
  if (session.apiRetry) return { ...line, isWorking: false, text: "Reconnecting", retryAt: session.apiRetry.retryAt };
  return { ...line, text: describeStep(session.step) };
}

/** Stays the same while the reply is written, so that only a new step draws the line again. */
export function useRunningLine(session: SessionState | null): RunningLine | null {
  const { text = null, isWorking = false, startedAt = null, retryAt = null } = runningLineOf(session) ?? {};
  return useMemo(() => (text === null ? null : { text, isWorking, startedAt, retryAt }), [text, isWorking, startedAt, retryAt]);
}

export function runningTextAt({ text, retryAt }: RunningLine, now: number): string {
  const seconds = retryAt === null ? 0 : Math.ceil((retryAt - now) / SECOND_TICK_MS);
  return seconds > 0 ? `${text} in ${seconds}s` : text;
}

export const runningTimeAt = ({ startedAt }: RunningLine, now: number): string | undefined => (startedAt === null ? undefined : formatDuration(now - startedAt));
