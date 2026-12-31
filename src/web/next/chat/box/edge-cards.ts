import { APP_APPROVAL_SETTLED_LABELS, askOf } from "../../../../shared/index.ts";
import type { Message, WorkerId } from "../../../../shared/index.ts";
import { ApiError } from "../../../client.ts";
import type { CardAnswer, StepForYou, WaitingCard } from "../../../data-view.ts";
import { cleanOptionLabel } from "../../../decision-actions.ts";
import { errorLine, webErrorText } from "../../../format.ts";
import { plainLines, textOf } from "../../../plainText.ts";
import type { Words } from "../../../plainText.ts";
import { routerDecisionText } from "../../../router-decision-text.ts";
import type { PermissionAnswers } from "../../../ui/strip.tsx";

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
export function questionLineOf(question: string, context: string | null): Words {
  const { title, emphasized } = routerDecisionText(question, context ?? "");
  if (emphasized) return [title];
  const lines = plainLines(`${question}\n${context ?? ""}`).filter((line) => textOf(line) !== "");
  return lines.findLast((line) => ASKS.test(textOf(line))) ?? lines[0] ?? [question];
}

/** The options as they are shown. Two that would then read the same keep all of their words. */
export function answersOf(options: readonly string[]): readonly string[] {
  const names = options.map(cleanOptionLabel);
  return new Set(names).size === names.length ? names : options;
}

const isTurnedDown = (error: unknown): error is ApiError => error instanceof ApiError && error.status >= 400 && error.status < 500 && error.status !== 408;

/** The one sentence of an approval. */
export const permissionLineOf = ({ app }: WaitingCard): string => (app ? `Let it control ${app.appName} for this run?` : "Run this without the sandbox?");

export const isYes = (reply: CardAnswer["reply"]): boolean => reply?.choice === "allow" || reply?.choice === "approve";

/** The buttons of an approval. No is safe before all that it allows is known. While the first answer may still arrive, only the same one can follow it. */
export function permissionAnswersOf({ app }: WaitingCard, isKnown: boolean, { phase, reply, unsure, writable, submit }: CardAnswer): PermissionAnswers {
  const isSent = phase === "sending" || phase === "checking";
  const button = (label: string, allow: boolean, canChoose: boolean) => ({
    label, onClick: () => void submit({ allow }), busy: isSent && isYes(reply) === allow, off: !writable || !canChoose || (unsure && isYes(reply) !== allow),
  });
  const deny = button("Deny", false, true);
  return app && !app.decisions.includes("allow") ? { allow: deny } : { deny, allow: button("Allow", true, isKnown) };
}

/** Why an answer did not arrive, and whether sending the same one again could help. */
export function answerProblem(error: unknown, computer: string, unsure: boolean): { readonly text: string; readonly canRetry: boolean } {
  // The page itself held it back, and says why.
  if (error instanceof Error && !(error instanceof ApiError)) return { text: error.message, canRetry: true };
  if (unsure || !isTurnedDown(error)) return { text: `Not sent, ${computer} didn’t answer`, canRetry: true };
  // The card changed meanwhile and still waits, or the right to answer it can come back.
  return { text: `Not sent. ${errorLine(webErrorText(error))}`, canRetry: [403, 404, 409].includes(error.status) };
}

/** Whether someone answered it, rather than that it ran out or was withdrawn. */
export function wasAnswered(message: Message | undefined): boolean {
  const ask = message && askOf(message);
  return ask?.answered === true && !ask.closed && ask.chosenOption !== APP_APPROVAL_SETTLED_LABELS.expired;
}
