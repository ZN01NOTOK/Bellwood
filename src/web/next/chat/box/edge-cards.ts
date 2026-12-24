import { APP_APPROVAL_SETTLED_LABELS, askOf } from "../../../../shared/index.ts";
import type { Message, WorkerId } from "../../../../shared/index.ts";
import { ApiError } from "../../../client.ts";
import type { StepForYou, WaitingCard } from "../../../data-view.ts";
import { cleanOptionLabel } from "../../../decision-actions.ts";
import { errorLine, webErrorText } from "../../../format.ts";
import { stripMarkdown } from "../../../plainText.ts";
import { routerDecisionText } from "../../../router-decision-text.ts";

/** One thing that waits for the reader and is answered on the top edge of the message box. */
export type EdgeCard =
  | { readonly key: string; readonly kind: "approval" | "question"; readonly card: WaitingCard }
  | { readonly key: string; readonly kind: "step"; readonly step: StepForYou };

/** Permissions first, then steps to do elsewhere, then questions. Each kind keeps the order in which it was asked. */
export function edgeCardsOf(cards: readonly WaitingCard[], steps: readonly StepForYou[]): EdgeCard[] {
  const isApproval = ({ kind }: WaitingCard) => kind === "sandbox" || kind === "app";
  return [
    ...cards.filter(isApproval).map((card): EdgeCard => ({ key: card.key, kind: "approval", card })),
    ...steps.map((step): EdgeCard => ({ key: step.key, kind: "step", step })),
    ...cards.filter((card) => !isApproval(card)).map((card): EdgeCard => ({ key: card.key, kind: "question", card })),
  ];
}

/** The permissions that one Worker asked for. */
export const cardsOfWorker = (cards: readonly WaitingCard[], workerId: WorkerId | undefined): WaitingCard[] =>
  workerId === undefined ? [] : cards.filter(({ sandbox, app }) => (sandbox ?? app)?.workerId === workerId);

const ASKS = /[?？]["'”’)）」』]*$/u;

/** The one sentence of a question. All of it stays in the conversation. */
export function questionLineOf(question: string, context: string | null): string {
  const { title, emphasized } = routerDecisionText(question, context ?? "");
  if (emphasized) return title;
  const lines = `${question}\n${context ?? ""}`.split("\n").map(stripMarkdown).filter((line) => line !== "");
  return lines.findLast((line) => ASKS.test(line)) ?? lines[0] ?? question;
}

/** The options as they are shown. Two that would then read the same keep all of their words. */
export function answersOf(options: readonly string[]): readonly string[] {
  const names = options.map(cleanOptionLabel);
  return new Set(names).size === names.length ? names : options;
}

const isTurnedDown = (error: unknown): error is ApiError => error instanceof ApiError && error.status >= 400 && error.status < 500 && error.status !== 408;

/** Why an answer did not arrive, and whether sending the same one again could help. */
export function answerProblem(error: unknown, computer: string, unsure: boolean): { readonly text: string; readonly canRetry: boolean } {
  if (unsure || !isTurnedDown(error)) return { text: `Not sent, ${computer} didn’t answer`, canRetry: true };
  // The card changed meanwhile and still waits.
  return { text: `Not sent. ${errorLine(webErrorText(error))}`, canRetry: error.status === 404 || error.status === 409 };
}

/** Whether someone answered it, rather than that it ran out or was withdrawn. */
export function wasAnswered(message: Message | undefined): boolean {
  const ask = message && askOf(message);
  return ask?.answered === true && !ask.closed && ask.chosenOption !== APP_APPROVAL_SETTLED_LABELS.expired;
}
