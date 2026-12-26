import { sentFilesOfDeliverables } from "../../../../shared/index.ts";
import type { SentFile } from "../../../../shared/index.ts";
import { recommendedIndexOf } from "../../../decision-actions.ts";
import { isReadOnly } from "../../../devices.ts";
import type { ShellContent } from "../../../components/WorkPanelShell.tsx";
import type { DeviceCards } from "../../../data-view.ts";
import type { CardAnswer } from "../../../use-card-answer.ts";
import type { WaitingCard } from "../../../waiting-cards.ts";
import { answersOf, isYes, permissionLineOf } from "../box/edge-cards.ts";
import type { CardEnd, CardSlot } from "./router-order.ts";

/** What one card says, whatever it asks for. */
export interface CardView {
  readonly text: string;
  readonly answers: readonly string[];
  readonly recommended: string | null;
}

/** What the id of a project in the list begins with. */
export const SLOT_ID = "waiting:";

export function viewOf(card: WaitingCard): CardView {
  const { decision, question, sandbox, app } = card;
  if (sandbox || app) return { text: permissionLineOf(card), answers: [], recommended: null };
  const recommended = decision && recommendedIndexOf(decision);
  const answers = answersOf(decision?.options ?? []);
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
export function answerIn({ options }: WaitingCard, reply: CardAnswer["reply"]): string | null {
  if (reply === null || reply.choice === null) return null;
  return answersOf(options)[options.indexOf(reply.choice)] ?? null;
}

export function endWordOf({ sandbox, app, expiresAt }: WaitingCard, { reply, at }: CardEnd): string {
  if ((sandbox || app) && reply) return isYes(reply) ? "Allowed" : "Denied";
  return expiresAt !== null && expiresAt <= at ? "Expired" : "Already answered";
}

export interface SlotName {
  readonly name: string;
  readonly computer: string;
  readonly isAway: boolean;
}

/** The project of a card, by the name that the left column shows. */
export function slotNameOf({ device, shown }: CardSlot, devices: readonly DeviceCards[], computerPms: ShellContent["computerPms"]): SlotName {
  const own = devices.find((entry) => entry.device === device);
  const pm = computerPms.get(device)?.find(({ id }) => id === shown.pmId);
  return { name: pm?.name ?? shown.decision?.pmName ?? "Project", computer: own?.name ?? "The computer", isAway: own !== undefined && isReadOnly(own.status) };
}
