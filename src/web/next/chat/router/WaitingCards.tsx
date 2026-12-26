import { memo, useMemo, useState } from "react";
import type { ReactNode, Ref } from "react";
import type { ShellContent } from "../../../components/WorkPanelShell.tsx";
import { useCardAnswer } from "../../../data-view.ts";
import type { DeviceCards } from "../../../data-view.ts";
import { DeviceScopeOf, useClient } from "../../../device-scope.tsx";
import { formatTime } from "../../../format.ts";
import { useKeptHeight, useWhileFree } from "../../../use-list-hold.ts";
import type { ListHold } from "../../../use-list-hold.ts";
import type { WaitingCard } from "../../../waiting-cards.ts";
import { Loader } from "../../../ui/loader.tsx";
import { PermissionCard, Question } from "../../../ui/question.tsx";
import { GroupTitle } from "../../../ui/row.tsx";
import { MessageFiles } from "../messages/Files.tsx";
import type { ChatFile } from "../messages/files.ts";
import { ReplyText } from "../messages/Reply.tsx";
import { answerProblem, permissionAnswersOf } from "../box/edge-cards.ts";
import { answerIn, endWordOf, filesWith, linesOf, SLOT_ID, slotNameOf, viewOf } from "./card-view.ts";
import { EntryActs } from "./EntryActs.tsx";
import type { RouterActs } from "./router-acts.ts";
import type { CardSlot } from "./router-order.ts";
import { handedFilesOf } from "./router-files.ts";

/** What a question says under its first line. */
export function AskDetails({ card, files }: { card: WaitingCard; files: readonly ChatFile[] }) {
  return (
    <>
      {card.context && <ReplyText text={card.context} />}
      <MessageFiles source={card.key} files={files} />
    </>
  );
}

/** One card, with its answer on the way, arrived or failed. */
export function WaitingAnswer({ project, hold, name, computer, onTurn, onReply }: {
  project: CardSlot;
  hold: ListHold;
  name: string;
  computer: string;
  onTurn: (cardKey: string) => void;
  /** Opens this very card where words can answer it. */
  onReply: () => void;
}) {
  const { key, shown, end, cards } = project;
  const answer = useCardAnswer(shown.key);
  // Words that come late would push the card that the reader is using, and a card that is over still shows what it said.
  const whole = useWhileFree(answer.detail, answer.detail === null || (hold.isStill && hold.at !== key));
  // The card before this one had the focus, and its buttons are gone.
  const [takeFocus] = useState(!hold.byMouse && hold.at === key);
  const card = whole?.card ?? shown;
  const { text, answers, recommended } = viewOf(card);
  const isReady = whole?.status === "ready";
  const client = useClient();
  const details = useMemo(() => {
    const files = handedFilesOf(filesWith(card), client.url);
    return card.context || files.length > 0 ? <AskDetails card={card} files={files} /> : undefined;
  }, [card, client]);
  const isUnread = end === null && whole?.status === "error";
  const isSent = answer.phase === "sending" || answer.phase === "checking";
  const chosen = answerIn(card, end?.reply ?? (isSent ? answer.reply : null));
  const isPermission = card.sandbox !== null || card.app !== null;
  const problem = end === null && answer.phase === "failed" ? answerProblem(answer.error, computer, answer.unsure) : null;
  const error = problem?.text ?? (isUnread ? `Couldn’t load ${isPermission ? "the whole request" : "this question"}` : null);
  const onRetry = problem === null ? () => whole?.retry() : problem.canRetry && !answer.needsUpload ? answer.retry : undefined;
  const onDismissError = problem !== null && !answer.unsure ? answer.dismiss : undefined;
  const at = cards.findIndex((one) => one.key === shown.key) + 1;
  const pages = cards.length > 1 ? { at, of: cards.length, onGo: (to: number) => onTurn(cards[to - 1]!.key) } : undefined;
  if (isPermission) {
    const { deny, allow } = permissionAnswersOf(card, isReady, answer);
    return (
      <PermissionCard
        id={shown.key}
        text={text}
        lines={[...linesOf(card), ...(card.expiresAt === null ? [] : [`Waits until ${formatTime(card.expiresAt)}`])]}
        loading={end === null && !isReady}
        pages={pages}
        ended={end && endWordOf(card, end)}
        deny={deny}
        allow={allow}
        error={error}
        onRetry={onRetry}
        onDismissError={onDismissError}
        takeFocus={takeFocus}
      />
    );
  }
  return (
    <Question
      place="card"
      id={shown.key}
      text={text}
      details={!isReady && end === null ? <Loader /> : details}
      answers={isReady || end !== null ? answers : []}
      recommended={recommended}
      off={!answer.writable || isSent}
      onAnswer={(picked) => answer.submit({ optionIndex: answers.indexOf(picked), note: "" })}
      sending={isSent ? chosen : null}
      answered={end?.reply ? chosen : null}
      answeredElsewhere={end !== null && end.reply === null}
      link={end === null && (problem === null ? isReady && answers.length === 0 : answer.needsUpload) ? { label: `Reply in ${name}`, onClick: onReply } : undefined}
      pages={pages}
      error={error}
      onRetry={onRetry}
      onDismissError={onDismissError}
      takeFocus={takeFocus}
    />
  );
}

/** The question of one project under its name. */
export function WaitingSlot({ project, hold, name, computer, end, onTurn, acts }: {
  project: CardSlot;
  hold: ListHold;
  name: string;
  computer: string;
  /** Why it cannot be answered now, or which of two projects with one name it is. */
  end: string | undefined;
  onTurn: (cardKey: string) => void;
  acts: RouterActs;
}) {
  const { key, device, shown } = project;
  const box = useKeptHeight(hold.isFree);
  const open = (card?: string) => acts.onOpenConversation(device, shown.conversationId, card);
  return (
    <section id={SLOT_ID + key} aria-label={name}>
      <div className="nc-title"><GroupTitle flush name={name} {...(end ? { end } : {})} onOpen={() => open()} /></div>
      <div ref={box}>
        <DeviceScopeOf deviceKey={device}>
          <EntryActs device={device} pmId={shown.pmId} conversationId={shown.conversationId}>
            <WaitingAnswer key={shown.key} project={project} hold={hold} name={name} computer={computer} onTurn={onTurn} onReply={() => open(shown.key)} />
          </EntryActs>
        </DeviceScopeOf>
      </div>
    </section>
  );
}

/** What waits for an answer in every project, one card for each. */
export const WaitingCards = memo(function WaitingCards({ slots, hold, listRef, devices, computerPms, onTurn, acts }: {
  slots: readonly CardSlot[];
  hold: ListHold;
  listRef: Ref<HTMLDivElement>;
  devices: readonly DeviceCards[];
  computerPms: ShellContent["computerPms"];
  onTurn: (cardKey: string) => void;
  acts: RouterActs;
}): ReactNode {
  const names = slots.map((slot) => slotNameOf(slot, devices, computerPms));
  return (
    <div ref={listRef} role="group" aria-label="Waiting for you" className="nc-parts">
      {slots.map((slot, i) => {
        const { name, computer, isAway } = names[i]!;
        const isTwin = names.some((other, j) => j !== i && other.name === name);
        const end = isAway ? "Offline" : isTwin ? computer : undefined;
        return <WaitingSlot key={slot.key} project={slot} hold={hold} name={name} computer={computer} end={end} onTurn={onTurn} acts={acts} />;
      })}
    </div>
  );
});
