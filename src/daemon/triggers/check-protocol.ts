import type { TriggerCheckResult } from "../../shared/trigger-event.ts";
import { z } from "zod";
import {
  MAX_NODE_ARTIFACT_COMMIT_CHARS, REVIEW_PR_URL_MAX_CHARS, TASK_GROUP_SCAN_ROWS,
  TRIGGER_CHECK_INPUT_BYTES, TRIGGER_CHECK_OUTPUT_BYTES, TRIGGER_EVENT_REASON_MAX_CHARS,
} from "../../shared/limits.ts";
import { REVIEW_VERDICTS } from "../../shared/review.ts";
import { WORKER_REPORT_STATUSES } from "../../shared/worker.ts";
import { checkWorkerRoleName, normalizeWorkerRoleName } from "../../shared/worker-role-name.ts";

const id = z.int().positive();
const fact = z.object({
  kind: z.enum(["report", "review-result", "turn-failed"]),
  workerId: id,
  role: z.string().transform(normalizeWorkerRoleName).refine((name) => checkWorkerRoleName(name) === null).nullable(),
  status: z.enum([...WORKER_REPORT_STATUSES, ...REVIEW_VERDICTS, "failed"]).nullable(),
});
const eventSchema = fact.extend({
  messageId: id.nullable(),
  groupId: id.nullable(),
  prUrl: z.string().max(REVIEW_PR_URL_MAX_CHARS).nullable(),
  reportedCommit: z.string().max(MAX_NODE_ARTIFACT_COMMIT_CHARS).regex(/^[a-f0-9]+$/i).nullable(),
});
const coverage = z.object({
  scope: z.enum(["group", "worker"]),
  throughEventId: id.nullable().default(null),
  throughMessageId: id.nullable().default(null),
  complete: z.boolean(),
}).refine((history) => history.scope === "group"
  ? history.throughEventId !== null
  : history.throughEventId === null && history.throughMessageId !== null);

export interface CheckFacts {
  event: z.infer<typeof eventSchema>;
  history: (z.input<typeof coverage> & { items: readonly z.infer<typeof fact>[] }) | null;
}

function publicUrl(raw: string | null): string | null {
  if (!raw || !URL.canParse(raw)) return null;
  const url = new URL(raw);
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) return null;
  return url.origin + url.pathname;
}

export function checkInput(facts: CheckFacts): string {
  const event = eventSchema.parse(facts.event);
  event.prUrl = publicUrl(event.prUrl);
  const source = facts.history;
  const history = source && { ...coverage.parse(source), items: [] as z.infer<typeof fact>[] };
  const encode = () => JSON.stringify({ version: 1, event, history }) + "\n";
  if (source && history) {
    let bytes = Buffer.byteLength(encode());
    for (let i = source.items.length - 1; i >= 0; i--) {
      if (history.items.length === TASK_GROUP_SCAN_ROWS) break;
      const item = fact.parse(source.items[i]);
      bytes += Buffer.byteLength(JSON.stringify(item)) + 1;
      if (bytes > TRIGGER_CHECK_INPUT_BYTES) break;
      history.items.push(item);
    }
    history.items.reverse();
    if (source.items.length !== history.items.length) history.complete = false;
  }
  const input = encode();
  if (Buffer.byteLength(input) > TRIGGER_CHECK_INPUT_BYTES) throw new Error("Check input too large");
  return input;
}

const detail = z.string().trim().min(1).max(TRIGGER_EVENT_REASON_MAX_CHARS).regex(/^[^\p{Cc}\u2028\u2029]+$/u);
const output = z.discriminatedUnion("result", [
  z.strictObject({ result: z.literal("match"), evidence: detail.optional() }),
  z.strictObject({ result: z.literal("no_match") }),
  z.strictObject({ result: z.literal("unknown"), reason: detail.optional() }),
]);

export type CheckResult = TriggerCheckResult | {
  result: "failed";
  reason: "input" | "launch" | "exit" | "empty" | "invalid" | "overflow" | "io" | "timeout" | "validation";
} | { result: "cancelled" | "stale" | "overloaded" };

export function checkOutput(bytes: Buffer): CheckResult {
  if (bytes.length > TRIGGER_CHECK_OUTPUT_BYTES) return { result: "failed", reason: "overflow" };
  try {
    const raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    if (!raw.trim()) return { result: "failed", reason: "empty" };
    const value = output.parse(JSON.parse(raw));
    // The result is flat. Count separators outside strings because JSON.parse silently overwrites duplicate keys.
    if (raw.replace(/"(?:[^"\\]|\\.)*"/g, "").split(":").length === Object.keys(value).length + 1) return value;
  } catch {
    // Malformed output may contain secrets.
  }
  return { result: "failed", reason: "invalid" };
}
