import {
  APP_APPROVAL_SETTLED_LABELS, CONFIRM_REJECT_OPTION, isTaskNodeWaitingDecision,
  type AppApprovalDecision, type AppApprovalId, type GateRef, type MessageId, type PendingDecision, type ResolveRouterItemResponse, type SandboxApprovalDecision, type SandboxApprovalId,
  type TaskGraph,
} from "../shared/index.ts";
import type { AnswerReceipt, AnswerRequest } from "./card-answers.ts";
import type { HubClient } from "./client.ts";

const RECOMMENDED_PREFIX = /^(?:\(\s*(?:recommended|推荐)\s*\)|（\s*推荐\s*）)\s*/i;

export interface DecisionSubmissionInput {
  optionIndex: number | null;
  note: string;
  /** The note names files that were uploaded for it. */
  hasFiles?: boolean;
}

export function cleanOptionLabel(raw: string): string {
  return raw.replace(RECOMMENDED_PREFIX, "");
}

export function recommendedIndexOf(decision: Pick<PendingDecision, "options" | "source">): number | null {
  const rec = decision.source.recommended ?? null;
  if (rec !== null) {
    const exact = decision.options.indexOf(rec);
    if (exact >= 0) return exact;
  }
  const prefixed = decision.options.findIndex((opt) => RECOMMENDED_PREFIX.test(opt));
  return prefixed >= 0 ? prefixed : null;
}

const noteOf = (note: string) => (note === "" ? {} : { note });

function itemReceipt({ item }: ResolveRouterItemResponse, clientId: string, isAsked: (item: Extract<ResolveRouterItemResponse["item"], { kind: "decision" }>) => boolean): AnswerReceipt | null {
  if (item?.kind !== "decision" || item.status !== "resolved" || !isAsked(item) || item.resolution?.clientId !== clientId) return null;
  return { chosenOption: item.resolution.chosenOption, note: item.resolution.note };
}

/** Every caller has to say whether the step is a checkpoint, since that decides how an answer is recorded. */
type GateStep = Omit<GateRef, "checkpoint"> & { readonly askMessageId: MessageId | null; readonly checkpoint: boolean };

/** The step has to have moved on from this very question. */
function hasMovedOn(graph: TaskGraph | undefined, { graphId, nodeKey, askMessageId }: GateStep): boolean {
  if (graph?.id !== graphId) return false;
  const node = graph.nodes.find(({ key }) => key === nodeKey);
  return node === undefined || !isTaskNodeWaitingDecision(node) || node.gateAskMessageId !== askMessageId;
}

/** An answer to a step of a task graph. A note alone sends a checkpoint back. */
export function gateRequest(client: Pick<HubClient, "postTaskGraphDecide">, step: GateStep, choice: string | null, rawNote: string): AnswerRequest {
  const note = rawNote.trim();
  const expects = { chosenOption: choice ?? (step.checkpoint ? CONFIRM_REJECT_OPTION : null), note };
  return {
    reply: { choice, note }, expects,
    send: async (clientId) => {
      const { graph } = await client.postTaskGraphDecide(step.graphId, step.nodeKey, { clientId, ...(step.askMessageId !== null && { askMessageId: step.askMessageId }), choice, ...noteOf(note) });
      return hasMovedOn(graph, step) ? expects : null;
    },
  };
}

/** An answer to a question in the chat, named by its message. */
export function askRequest(client: Pick<HubClient, "postAnswerAsk" | "postTaskGraphDecide">, { messageId, gateRef }: { messageId: MessageId; gateRef?: GateRef | undefined }, choice: string | null, rawNote: string): AnswerRequest {
  if (gateRef) return gateRequest(client, { ...gateRef, checkpoint: gateRef.checkpoint === true, askMessageId: messageId }, choice, rawNote);
  const note = rawNote.trim();
  return {
    reply: { choice, note }, expects: { chosenOption: choice, note },
    send: async (clientId) => itemReceipt(await client.postAnswerAsk(messageId, { clientId, choice, ...noteOf(note) }), clientId, ({ askMessageId }) => askMessageId === messageId),
  };
}

/** An answer to a listed card, or null when there is nothing to send. */
export function decisionRequest(client: Pick<HubClient, "postResolveRouterItem" | "postTaskGraphDecide">, { source, options, askMessageId }: PendingDecision, { optionIndex, note: rawNote }: DecisionSubmissionInput): AnswerRequest | null {
  const note = rawNote.trim();
  const choice = optionIndex === null ? null : options[optionIndex];
  if (choice === undefined || (choice === null && note === "")) return null;
  if (source.kind === "gate") return gateRequest(client, { graphId: source.graphId, nodeKey: source.nodeKey, checkpoint: source.checkpoint, askMessageId }, choice, note);
  const { itemId } = source;
  return {
    reply: { choice, note }, expects: { chosenOption: choice, note },
    send: async (clientId) => itemReceipt(await client.postResolveRouterItem(itemId, { clientId, optionIndex, ...noteOf(note) }), clientId, ({ id }) => id === itemId),
  };
}

export const SANDBOX_SETTLED_LABELS = { approve: "Approved", reject: "Rejected" } as const satisfies Record<SandboxApprovalDecision, string>;

export function sandboxRequest(client: Pick<HubClient, "postDecideSandboxApproval">, approvalId: SandboxApprovalId, decision: SandboxApprovalDecision): AnswerRequest {
  const expects = { chosenOption: SANDBOX_SETTLED_LABELS[decision], note: "" };
  return {
    reply: { choice: decision, note: "" }, expects,
    send: async (clientId) => {
      const { approval } = await client.postDecideSandboxApproval(approvalId, { decision, clientId });
      return approval?.id === approvalId && approval.decisionClientId === clientId && approval.status !== "pending" ? expects : null;
    },
  };
}

export function appRequest(client: Pick<HubClient, "postDecideAppApproval">, approvalId: AppApprovalId, decision: AppApprovalDecision): AnswerRequest {
  const expects = { chosenOption: APP_APPROVAL_SETTLED_LABELS[decision === "allow" ? "allowed" : "denied"], note: "" };
  return {
    reply: { choice: decision, note: "" }, expects,
    send: async (clientId) => {
      const { approval } = await client.postDecideAppApproval(approvalId, { decision, clientId });
      return approval?.id === approvalId && approval.decisionClientId === clientId && approval.status !== "pending" ? expects : null;
    },
  };
}
