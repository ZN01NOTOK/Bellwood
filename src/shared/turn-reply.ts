import type { Message, MessageId, MessageStatus } from "./domain.ts";
import type { AgentVendor } from "./vendors.ts";

export interface TurnReplyView {
  request: Message;
  reply: Message | null;
  vendor?: AgentVendor | null;
}

export type TurnReplyState =
  | { kind: "waiting" }
  | { kind: "replied"; reply: Message }
  | { kind: "silent" }
  | { kind: "ended"; status: Extract<MessageStatus, "stopped" | "cancelled" | "failed">; reason: string | null; vendor?: AgentVendor | null };

export function replyIdOf(message: Pick<Message, "sender" | "meta">): MessageId | null {
  if (message.sender !== "user") return null;
  const id = message.meta?.["replyId"];
  return typeof id === "number" && Number.isInteger(id) && id > 0 ? id : null;
}

const stateCache = new WeakMap<Message, { reply: Message | null; vendor: AgentVendor | null | undefined; state: TurnReplyState }>();
const WAITING: TurnReplyState = { kind: "waiting" };
const SILENT: TurnReplyState = { kind: "silent" };

/**
 * Precondition: request is a user message and reply is its linked agent reply when present.
 * Postcondition: returns a reference-stable TurnReplyState; when status is "failed" and vendor is
 * known, carries vendor on the ended state so callers attribute errors accurately.
 */
export function turnReplyStateOf(request: Message, reply: Message | null, vendor?: AgentVendor | null): TurnReplyState {
  const cached = stateCache.get(request);
  if (cached !== undefined && cached.reply === reply && cached.vendor === vendor) return cached.state;
  const state = computeState(request, reply, vendor);
  stateCache.set(request, { reply, vendor, state });
  return state;
}

function computeState(request: Message, reply: Message | null, vendor?: AgentVendor | null): TurnReplyState {
  switch (request.status) {
    case "replied":
      return reply === null ? SILENT : { kind: "replied", reply };
    case "stopped":
    case "cancelled":
      return { kind: "ended", status: request.status, reason: null };
    case "failed":
      return { kind: "ended", status: "failed", reason: request.failureReason, ...(vendor ? { vendor } : {}) };
    case "queued":
    case "delivered":
    case "processing":
    case null:
      return WAITING;
  }
}
