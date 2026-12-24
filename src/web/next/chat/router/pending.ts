import { ATTACHMENTS_MISSING_MESSAGE } from "../../../../shared/index.ts";
import { ApiError } from "../../../client.ts";
import { webErrorText } from "../../../format.ts";
import type { RouterTurnEntry } from "../../../router-stream.ts";
import type { PendingMessage } from "../../../state.ts";
import { isRefusedCommand } from "../../../use-router-chat.ts";

/** One for each failure, since the words of a refused message go back into the box only once. */
const failed = new WeakMap<Error, PendingMessage>();

function failureOf(error: unknown): Pick<PendingMessage, "failure" | "reason"> {
  // The page itself gave up before it asked, such as for a project that went away.
  if (error instanceof Error && !(error instanceof ApiError)) return { failure: "rejected", reason: { text: error.message, raw: "" } };
  if (!isRefusedCommand(error)) return {};
  return (error as ApiError).message === ATTACHMENTS_MISSING_MESSAGE ? { failure: "attachments_missing" } : { failure: "rejected", reason: webErrorText(error) };
}

/** What the reader wrote to Router and has not arrived, in the form that the message box knows from a project. */
export function pendingOf({ clientId, inputText: text, attachments, createdAt, status, unsentError: error }: RouterTurnEntry): PendingMessage {
  const base = { clientId, conversationId: 0, pmId: null, text, attachments, createdAt };
  if (status !== "send_failed") return { ...base, phase: "sending" };
  const known = error instanceof Error ? failed.get(error) : undefined;
  if (known) return known;
  const pending: PendingMessage = { ...base, phase: "failed", ...failureOf(error) };
  if (error instanceof Error) failed.set(error, pending);
  return pending;
}
