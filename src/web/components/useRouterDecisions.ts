import { useCallback, useEffect, useMemo, useState } from "react";
import { useStore } from "zustand";
import type { ConversationId, PendingDecision } from "../../shared/index.ts";
import { answerKey, cardAnswers, type CardAnswerState } from "../card-answers.ts";
import type { HubClient } from "../client.ts";
import { clearDecisionDraft, getDecisionDraft, routerDecisionDraftKey, setDecisionDraft } from "../decision-drafts.ts";
import { errorText, type ErrorLike } from "../format.ts";
import type { FleetDecisionEntry } from "../selectors.ts";
import { answerCard, subjectOf } from "../use-card-answer.ts";
import { useWaitingSource } from "../use-waiting.ts";

export interface ClosedRouterDraft {
  decisionKey: string;
  draftKey: string;
  pmName: string;
  question: string;
  deviceKey: string;
  conversationId: ConversationId;
}

const draftKeyOf = (entry: FleetDecisionEntry) => routerDecisionDraftKey(entry.deviceId, entry.decision);
const answerKeyOf = ({ card }: FleetDecisionEntry) => answerKey(subjectOf(card));
const isOnItsWay = (state: CardAnswerState | undefined) => state?.phase === "sending" || state?.phase === "checking";
const isSameCard = (a: FleetDecisionEntry, b: FleetDecisionEntry) => a.decision.key === b.decision.key && draftKeyOf(a) === draftKeyOf(b);

function closedDraftOf(entry: FleetDecisionEntry): ClosedRouterDraft {
  return {
    decisionKey: entry.decision.key,
    draftKey: draftKeyOf(entry),
    pmName: entry.decision.pmName,
    question: entry.decision.question,
    deviceKey: entry.deviceKey,
    conversationId: entry.decision.conversationId,
  };
}

export function useRouterDecisions(decisions: readonly FleetDecisionEntry[], clientForDevice: (deviceKey: string) => HubClient) {
  const source = useWaitingSource();
  const answers = useStore(cardAnswers.store);
  const [selectedDecisionKey, setSelectedDecisionKey] = useState<string | null>(null);
  const [scrollResetToken, setScrollResetToken] = useState(0);
  const [closedDraft, setClosedDraft] = useState<ClosedRouterDraft | null>(null);
  const [trackedExpanded, setTrackedExpanded] = useState<FleetDecisionEntry | null>(null);

  const visibleDecisions = useMemo(() => {
    const open = decisions.filter((entry) => answers[answerKeyOf(entry)]?.phase !== "answered");
    return open.length === decisions.length ? decisions : open;
  }, [decisions, answers]);
  const { decisionErrors, busyDecisions } = useMemo(() => {
    const errors: Record<string, ErrorLike> = {};
    const busy = new Set<string>();
    for (const entry of decisions) {
      const state = answers[answerKeyOf(entry)];
      if (state?.phase === "failed") errors[entry.decision.key] = errorText(state.error);
      else if (isOnItsWay(state)) busy.add(entry.decision.key);
    }
    return { decisionErrors: errors as Readonly<Record<string, ErrorLike>>, busyDecisions: busy as ReadonlySet<string> };
  }, [decisions, answers]);

  // Promote a remotely closed card with an unsent draft during render so the next card never mounts in its slot.
  let activeClosedDraft = closedDraft;
  if (activeClosedDraft !== null && getDecisionDraft(activeClosedDraft.draftKey).trim() === "") {
    activeClosedDraft = null;
    setClosedDraft(null);
  }
  // While its answer is on the way, only that answer tells whether the draft was sent.
  const isTrackedOnItsWay = trackedExpanded !== null && isOnItsWay(answers[answerKeyOf(trackedExpanded)]);
  if (trackedExpanded !== null && !isTrackedOnItsWay && !decisions.some((entry) => isSameCard(entry, trackedExpanded)) && getDecisionDraft(draftKeyOf(trackedExpanded)).trim() !== "") {
    activeClosedDraft = closedDraftOf(trackedExpanded);
    setClosedDraft(activeClosedDraft);
    setTrackedExpanded(null);
  }

  const currentExpanded =
    activeClosedDraft !== null
      ? null
      : ((selectedDecisionKey !== null ? visibleDecisions.find((d) => d.decision.key === selectedDecisionKey) : undefined) ??
        visibleDecisions[0] ??
        null);

  useEffect(() => {
    if (isTrackedOnItsWay) return;
    setTrackedExpanded((prev) => (prev === currentExpanded || (prev !== null && currentExpanded !== null && isSameCard(prev, currentExpanded)) ? prev : currentExpanded));
  }, [currentExpanded, isTrackedOnItsWay]);

  const handleNoteChange = useCallback((decision: PendingDecision, draftKey: string, value: string) => {
    const { key, pmId, conversationId } = decision;
    setSelectedDecisionKey(key);
    setDecisionDraft(draftKey, value, { pmId, conversationId });
    const entry = decisions.find((own) => own.decision.key === key);
    if (entry) cardAnswers.dismiss(answerKeyOf(entry));
  }, [decisions]);

  const handleShowDecision = useCallback((key: string) => {
    setClosedDraft(null);
    setSelectedDecisionKey(key);
  }, []);

  const handleSelectKey = useCallback((key: string) => {
    handleShowDecision(key);
    setScrollResetToken((n) => n + 1);
  }, [handleShowDecision]);

  const handleDismissClosedDraft = useCallback(() => {
    setClosedDraft((prev) => {
      if (prev !== null) clearDecisionDraft(prev.draftKey);
      return null;
    });
    setSelectedDecisionKey(null);
  }, []);

  const handleDecisionSubmit = useCallback((entry: FleetDecisionEntry, optionIndex: number | null, note: string) => {
    // Another card must not take its place while the answer is on the way, and a failure shows on the card itself.
    setSelectedDecisionKey(entry.decision.key);
    answerCard(entry.card, { optionIndex, note }, { client: clientForDevice(entry.deviceKey), hub: source.hub(entry.card.device) });
  }, [clientForDevice, source]);

  return {
    visibleDecisions,
    busyDecisions,
    closedDraft: activeClosedDraft,
    decisionErrors,
    selectedDecisionKey,
    scrollResetToken,
    handleNoteFocus: setSelectedDecisionKey as (key: string) => void,
    handleNoteChange,
    handleShowDecision,
    handleSelectKey,
    handleDismissClosedDraft,
    handleDecisionSubmit,
  };
}
