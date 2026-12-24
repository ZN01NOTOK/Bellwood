import { sentFilesOfDeliverables } from "../../../../shared/index.ts";
import type { SentFile } from "../../../../shared/index.ts";
import { ApiError } from "../../../client.ts";
import { cleanOptionLabel, recommendedIndexOf } from "../../../decision-actions.ts";
import { isReadOnly } from "../../../devices.ts";
import type { DeviceView } from "../../../devices.ts";
import type { CardAnswer } from "../../../use-card-answer.ts";
import type { WaitingCard } from "../../../waiting-cards.ts";
import type { CardEnd, CardSlot } from "./router-order.ts";

/** What one card says, whatever it asks for. */
export interface CardView {
  readonly text: string;
  readonly answers: readonly string[];
  readonly recommended: string | null;
}

/** What the id of a project in the list begins with. */
export const SLOT_ID = "waiting:";

const PERMISSION_ANSWERS = ["Deny", "Allow"] as const;

export function viewOf({ decision, question, sandbox, app }: WaitingCard): CardView {
  if (sandbox) return { text: "Run this without the sandbox?", answers: PERMISSION_ANSWERS, recommended: null };
  if (app) return { text: `Let it control ${app.appName} for this run?`, answers: PERMISSION_ANSWERS, recommended: null };
  const recommended = decision && recommendedIndexOf(decision);
  const answers = decision?.options.map(cleanOptionLabel) ?? [];
  return { text: question, answers, recommended: recommended === null ? null : (answers[recommended] ?? null) };
}

/** An approval as plain lines. A Worker wrote some of them, so nothing in them may be drawn as anything else. */
export const linesOf = ({ sandbox, app }: WaitingCard): readonly string[] => (sandbox ?? app)?.text.split(/\n+/u).filter((line) => line.trim() !== "") ?? [];

/** What was handed over with a question. The ledger names the same copy twice, and only one of them knows where it came from. */
export function filesWith({ files, deliverables }: WaitingCard): readonly SentFile[] {
  const handed = sentFilesOfDeliverables(deliverables);
  return [...handed, ...files.filter(({ id }) => id === null || !handed.some((file) => file.id === id))];
}

/** The answer that a reply stands for on its card. */
export function answerIn({ sandbox, app, options }: WaitingCard, reply: CardAnswer["reply"]): string | null {
  if (reply === null || reply.choice === null) return null;
  if (sandbox || app) return reply.choice === "approve" || reply.choice === "allow" ? "Allow" : "Deny";
  return options.includes(reply.choice) ? cleanOptionLabel(reply.choice) : null;
}

export function endWordOf({ sandbox, app, expiresAt }: WaitingCard, { reply, at }: CardEnd): string {
  if ((sandbox || app) && reply) return reply.choice === "approve" || reply.choice === "allow" ? "Allowed" : "Denied";
  return expiresAt !== null && expiresAt <= at ? "Expired" : "Already answered";
}

/** Why an answer did not arrive, in one sentence. */
export function failureOf({ error, unsure }: Pick<CardAnswer, "error" | "unsure">, computer: string): string {
  if (error instanceof Error && !(error instanceof ApiError)) return error.message;
  if (unsure) return "Couldn’t confirm that your answer arrived";
  return error instanceof ApiError && error.status === 0 ? `Not sent, ${computer} didn’t answer` : "Couldn’t send your answer";
}

export interface SlotName {
  readonly name: string;
  readonly computer: string;
  readonly isAway: boolean;
}

/** The project of a card, by the name that the left column shows. */
export function slotNameOf({ device, shown }: CardSlot, devices: readonly DeviceView[]): SlotName {
  const own = devices.find(({ key }) => key === device);
  const pm = own?.state.pms.find(({ id }) => id === shown.pmId);
  return { name: pm?.name ?? shown.decision?.pmName ?? "Project", computer: own?.info.name ?? "The computer", isAway: own !== undefined && isReadOnly(own.status) };
}
