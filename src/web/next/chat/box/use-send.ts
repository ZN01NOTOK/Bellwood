import { useEffect, useMemo, useState } from "react";
import { useStore } from "zustand";
import { useAnswerPhases, useCardAnswer } from "../../../data-view.ts";
import { SETTLE_MS } from "../../../limits.ts";
import type { DraftSlot, StagedFiles } from "../../../upload.ts";
import { usePressGuard, useSettled } from "../../../use-press-guard.ts";
import { draftUse } from "./draft-use.ts";
import { sendTo } from "./send-to.ts";
import type { EdgeQuestion, Written } from "./send-to.ts";

/** What is in the box, and whether it is on its way to a question. */
export function useWritten(draft: DraftSlot, { files }: Pick<StagedFiles, "files">): { readonly written: Written; readonly isReplying: boolean } {
  const text = useStore(draft.store);
  const pick = useStore(draft.pick);
  const use = draftUse(draft);
  const { begunAs, askedBy } = useStore(use);
  const [phase] = useAnswerPhases(useMemo(() => (askedBy === null ? [] : [askedBy]), [askedBy]));
  const isBlank = text.trim() === "";
  useEffect(() => {
    if (isBlank) use.setState({ begunAs: null });
  }, [use, isBlank]);
  return { written: { text, begunAs, hasFiles: files.length > 0, hasPick: pick !== null }, isReplying: phase === "sending" || phase === "checking" };
}

/** Sends what is in the box to the question it answers, or else as a message. */
export function useSend({ question, written, draft, isReady, onMessage }: {
  question: EdgeQuestion | null;
  written: Written;
  draft: DraftSlot;
  /** Whether there is something to send and the box can send at all. */
  isReady: boolean;
  onMessage: (text: string) => void;
}) {
  const to = sendTo(question, written);
  const key = to.card?.key ?? null;
  const { phase, writable, detail, submit: answer } = useCardAnswer(key);
  const takesAnswer = writable && detail?.status === "ready" && (phase === "idle" || phase === "failed");
  const canSend = isReady && to.tooLong === null && (key === null || takesAnswer);
  const submit = () => {
    if (!canSend) return;
    const text = written.text.trim();
    if (key === null) return onMessage(text);
    draftUse(draft).setState({ askedBy: key });
    answer({ optionIndex: null, note: text }, () => draft.clearIfMatch(text));
  };

  // Without a question nothing can change under a press, so nothing has to wait.
  const [hadQuestion, setHadQuestion] = useState(false);
  if (question !== null && !hadQuestion) setHadQuestion(true);
  const settle = hadQuestion ? SETTLE_MS : Number.NEGATIVE_INFINITY;
  return { to, canSend, submit, isSettled: useSettled(to.aim, settle), guard: usePressGuard(to.aim, settle) };
}
