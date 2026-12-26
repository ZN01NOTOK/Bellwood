import { useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { isPlaybackReplay } from "../../../playback-recovery.ts";
import type { ReplyKey, Run } from "../../../reply-play/run.ts";
import { useChatActs } from "./chat-acts.ts";

const isSame = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((text, i) => text === b[i]);

/** The run that brought a reply onto the page. A reply that has played keeps it, so that nothing is drawn again at the end. */
export function useRun(key: ReplyKey, parts: readonly string[]): Run | null {
  const { player } = useChatActs();
  useSyncExternalStore(player.subscribe, player.snapshot);
  const kept = useRef<Run | null>(null);
  const run = (kept.current = player.runOf(key) ?? kept.current);
  useSyncExternalStore(run?.subscribe ?? player.subscribe, () => run?.finished ?? true);
  return run && (!run.finished || isSame(run.parts, parts)) ? run : null;
}

/** Plays a reply that comes whole, if the reader saw that it was waited for. Returns whether it still plays. */
export function useArrival(key: ReplyKey, text: string | null, isAwaited: boolean | null, source: object | null, replay = false): boolean {
  const { player } = useChatActs();
  const last = useRef({ text, isAwaited });
  useLayoutEffect(() => {
    if (isAwaited === null) return; // Looking up a trimmed request does not end the wait.
    const was = last.current;
    last.current = { text, isAwaited };
    if (was.isAwaited && text !== null && text !== was.text && !replay && !isPlaybackReplay(source)) player.arrive(key, [text]);
  }, [player, key, text, isAwaited, source, replay]);
  return useSyncExternalStore(player.subscribe, () => player.runOf(key) !== null);
}
