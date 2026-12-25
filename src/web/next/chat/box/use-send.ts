import { useCallback, useEffect, useMemo, useState } from "react";
import { useStore } from "zustand";
import { agentTextOf } from "../../../../shared/index.ts";
import type { Attachment } from "../../../../shared/index.ts";
import { useAnswerPhases, useCardAnswer } from "../../../data-view.ts";
import { useClient } from "../../../device-scope.tsx";
import { SETTLE_MS } from "../../../limits.ts";
import { cardTarget, holdRead } from "../../../read-scope.ts";
import { uploadThenSend } from "../../../upload.ts";
import type { DraftSlot, StagedFiles, UploadOwner } from "../../../upload.ts";
import { usePressGuard, useSettled } from "../../../use-press-guard.ts";
import { begin, draftUse, turnTo } from "./draft-use.ts";
import { isBlank, isLongReply, sendTo } from "./send-to.ts";
import type { EdgeQuestion, Written } from "./send-to.ts";

// By question. An answer that may still arrive has to name the same files again. Any other one uploads them anew, since the computer cleans up old ones.
const uploaded = new WeakMap<Blob, Readonly<Record<string, Attachment>>>();
const uploadFor = (key: string, unsure: boolean, client: UploadOwner["client"]): UploadOwner["client"] => ({
  postUpload: async (file, name, held) => {
    const known = (unsure && uploaded.get(file)?.[key]) || await client.postUpload(file, name, held);
    uploaded.set(file, { ...uploaded.get(file), [key]: known });
    return known;
  },
});
const noteOf = (text: string, attachments: readonly (Attachment | undefined)[]): string => agentTextOf({ text: text.trim(), meta: { attachments } });

/** What is in the box, and whether it is on its way to a question. Until then `turn` can lead it to another one, or to none. */
export function useWritten(draft: DraftSlot, { files }: Pick<StagedFiles, "files">): { readonly written: Written; readonly holdsFiles: boolean; readonly isReading: boolean; readonly isReplying: boolean; readonly turn: (about: Written["about"]) => void } {
  const text = useStore(draft.store);
  const pick = useStore(draft.pick);
  const use = draftUse(draft, files);
  const { about, askedBy, reads } = useStore(use);
  const [phase] = useAnswerPhases(useMemo(() => (askedBy === null ? [] : [askedBy]), [askedBy]));
  const holdsFiles = files.length > 0 || reads > 0;
  const isEmpty = isBlank(text) && !holdsFiles;
  useEffect(() => {
    if (isEmpty) begin(draft, null);
  }, [draft, isEmpty]);
  const isReplying = phase === "sending" || phase === "checking";
  const turn = useCallback((to: Written["about"]) => {
    if (!isReplying) turnTo(draft, to);
  }, [draft, isReplying]);
  return { written: { text, note: noteOf(text, files.map(({ file }) => uploaded.get(file)?.[about ?? ""])), about: isEmpty ? null : about, hasFiles: files.length > 0, hasPick: pick !== null }, holdsFiles, isReading: reads > 0, isReplying, turn };
}

/** Sends what is in the box to the question it answers, or else as a message. */
export function useSend({ question, written, draft, staging, isReady, onMessage }: {
  question: EdgeQuestion | null;
  written: Written;
  draft: DraftSlot;
  staging: Pick<StagedFiles, "files" | "track" | "removeSent">;
  /** Whether there is something to send and the box can send at all. */
  isReady: boolean;
  onMessage: (text: string) => void;
}) {
  const client = useClient();
  const to = sendTo(question, written);
  const key = to.card?.key ?? null;
  const { phase, unsure, writable, detail, submit: answer } = useCardAnswer(key);
  const takesAnswer = writable && detail?.status === "ready" && (phase === "idle" || phase === "failed");
  const canSend = isReady && to.tooLong === null && (key === null || takesAnswer);
  const submit = () => {
    if (!canSend) return;
    const text = written.text.trim();
    if (to.card === null) return onMessage(text);
    const { key, device } = to.card;
    const use = draftUse(draft);
    const files = staging.files.map(({ file }) => file);
    const reply = (attachments: Attachment[]) => {
      const note = noteOf(text, attachments);
      // While the files were on their way, the reader may have turned to another question. A note that got too long says so in the box.
      if (use.getState().about !== key || isLongReply(note)) return;
      const isSent = answer({ optionIndex: null, note, hasFiles: files.length > 0 }, () => {
        const { about } = use.getState();
        // It can arrive late, when the reader has turned the same words to another question.
        if (about !== null && about !== key) return;
        draft.clearIfMatch(text);
        staging.removeSent(files);
      });
      if (isSent) use.setState({ askedBy: key });
    };
    if (files.length === 0) return reply([]);
    staging.track(uploadThenSend(files, { client: uploadFor(key, unsure, client), held: holdRead(cardTarget(device, to.card)) }, reply));
  };

  // Without a question nothing can change under a press, so nothing has to wait.
  const [hadQuestion, setHadQuestion] = useState(false);
  if (question !== null && !hadQuestion) setHadQuestion(true);
  const settle = hadQuestion ? SETTLE_MS : Number.NEGATIVE_INFINITY;
  return { to, canSend, submit, isSettled: useSettled(to.aim, settle), guard: usePressGuard(to.aim, settle) };
}
