import { TOOL_ACTIVITY_PROMOTE_MS } from "../../../../shared/limits.ts";
import type { LiveActivity } from "../../../../shared/tool-activity.ts";
import { useEffect, useMemo, useState } from "react";
import type { SessionState } from "../../../../shared/index.ts";
import { actionStartedAt, hasAgentStatus } from "../../../components/AgentStatus.tsx";
import { formatResetTime } from "../../../format.ts";
import { SECOND_TICK_MS } from "../../../limits.ts";
import { isWaitingForQuota } from "../../../selectors.ts";
import { describeStep, formatDuration, rateLimitedText, STEP_TEXT } from "../../../step-labels.ts";

export interface RunningLine {
  readonly text: string;
  readonly items?: LiveActivity[];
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

function preparing(label: string) {
  if (label.startsWith("Reading ")) return "Preparing to read " + label.slice(8);
  if (label.startsWith("Editing ")) return "Preparing to edit " + label.slice(8);
  if (label.startsWith("Writing ")) return "Preparing to write " + label.slice(8);
  if (label.startsWith("Using ")) return "Preparing to use " + label.slice(6);
  if (label.startsWith("Opening ")) return "Preparing web request";
  return label + " (requested)";
}

/** What the agent does now, or null when it does nothing. */
export function runningLineOf(session: SessionState | null, promoted?: number | null): RunningLine | null {
  if (session === null || !hasAgentStatus(session)) return null;
  const line = { isWorking: true, startedAt: actionStartedAt(session), retryAt: null };
  if (isWaitingForQuota(session)) {
    const resetsAt = session.rateLimit?.resetsAt;
    return { ...line, isWorking: false, text: rateLimitedText(resetsAt ? formatResetTime(resetsAt) : null) };
  }
  if (session.activity === "stopping") return STOPPING;
  if (session.activity === "preparing") return { ...line, text: STEP_TEXT[session.activity] };
  if (session.apiRetry) return { ...line, isWorking: false, text: "Reconnecting", retryAt: session.apiRetry.retryAt };
  const snapshot = session.toolActivity;
  const items = snapshot && snapshot.turnId === session.activeTurnId ? snapshot.items : undefined;
  const first = items?.[0];
  const selected = promoted === undefined || first?.startedAt === null ? first : items?.find(c => c.id === promoted);
  if (selected && (!selected.background || session.activity === "background" || session.step?.type === "tool_use")) {
    const parallel = snapshot && snapshot.total > 1 ? " and " + (snapshot.total - 1) + (snapshot.more ? "+" : "") + " more" : "";
    const text = selected.startedAt === null ? preparing(selected.label) :
      selected.background ? selected.label + " in background" : selected.label + parallel;
    return { ...line, text, items, startedAt: selected.startedAt };
  }
  if (session.activity === "background") return { ...line, items, text: STEP_TEXT.background };
  if (session.step?.type === "tool_use" && (!session.vendor || session.vendor === "claude" || session.vendor === "codex")) {
    return { ...line, items, text: session.stepStartedAt === null ? "Preparing tool" : "Working", startedAt: snapshot ? null : line.startedAt };
  }
  return { ...line, items, text: describeStep(session.step) };
}

/** Stays the same while the reply is written, so that only a new step draws the line again. */
export function useRunningLine(session: SessionState | null): RunningLine | null {
  const first = session?.toolActivity?.items[0];
  const id = first?.id;
  const startedAt = first?.startedAt;
  const [ready, setReady] = useState<number | null>(null);
  const delay = useMemo(() => startedAt == null ? 0 : Math.max(0, Math.min(TOOL_ACTIVITY_PROMOTE_MS, startedAt + TOOL_ACTIVITY_PROMOTE_MS - Date.now())), [startedAt]);
  useEffect(() => {
    if (!id || !delay) return;
    const timer = setTimeout(() => setReady(id), delay);
    return () => clearTimeout(timer);
  }, [id, delay]);
  const { text = null, items, isWorking = false, startedAt: since = null, retryAt = null } = runningLineOf(session, delay ? ready : id) ?? {};
  return useMemo(() => (text === null ? null : { text, items, isWorking, startedAt: since, retryAt }), [text, items, isWorking, since, retryAt]);
}

export function runningTextAt({ text, retryAt }: RunningLine, now: number): string {
  const seconds = retryAt === null ? 0 : Math.ceil((retryAt - now) / SECOND_TICK_MS);
  return seconds > 0 ? `${text} in ${seconds}s` : text;
}

export const runningTimeAt = ({ startedAt }: RunningLine, now: number): string | undefined => (startedAt === null ? undefined : formatDuration(now - startedAt));
