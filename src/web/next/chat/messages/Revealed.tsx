import { memo, useLayoutEffect, useRef, useSyncExternalStore } from "react";
import type { ReactNode } from "react";
import { useSourceMark } from "../../../reply-play/lines.ts";
import type { Run, RunView } from "../../../reply-play/run.ts";
import { splitMarkdownBlocks } from "../../../streaming-markdown.ts";
import { useChatActs } from "./chat-acts.ts";

/** Paragraphs that are done never draw again. A text with references is one block, since they may stand anywhere in it. */
function blocksOf(text: string): readonly string[] {
  if (/^ {0,3}\[[^\]\n]+\]:/m.test(text)) return [text];
  const { frozen, tail } = splitMarkdownBlocks(text);
  return tail.trim() === "" ? frozen : [...frozen, tail];
}

export const Block = memo(function DrawnBlock({ text, before, start, draw }: { text: string; before: string | undefined; start: number; draw: (text: string) => ReactNode }) {
  const mark = useSourceMark("start", String(start));
  return <div ref={mark} className={before === undefined ? "" : /^#{1,6}\s/u.test(before) ? "pt-1" : "pt-5"}>{draw(text)}</div>;
});

/** A reply that appears at the speed of the player. All text that is settled is laid out at once and only uncovered. */
export function Revealed({ run, isMessage, draw }: { run: Run; isMessage: boolean; draw: (text: string) => ReactNode }) {
  const { player } = useChatActs();
  const version = useSyncExternalStore(run.subscribe, run.snapshot);
  const outer = useRef<HTMLDivElement>(null);
  const inner = useRef<HTMLDivElement>(null);
  const blocks = run.parts.flatMap((part, i) => blocksOf(i === run.parts.length - 1 ? part.slice(0, run.drawLength) : part));

  useLayoutEffect(() => {
    const view: RunView = { outer: outer.current!, blocks: () => [...(inner.current?.children ?? [])] as HTMLElement[] };
    if (!run.finished) player.attach(run, view, isMessage);
    const observer = new ResizeObserver(() => {
      if (!run.finished && run.view === view) player.lay(run);
    });
    observer.observe(inner.current!);
    return () => {
      observer.disconnect();
      player.detach(run, view);
    };
  }, [run, player, isMessage]);
  useLayoutEffect(() => {
    if (!run.finished && version === run.version && run.view?.outer === outer.current) player.lay(run);
  }, [run, player, version]);

  const content = [];
  let start = 0;
  for (const [i, text] of blocks.entries()) {
    content.push(<Block key={i} text={text} before={blocks[i - 1]} start={start} draw={draw} />);
    start += text.length;
  }
  return (
    <div ref={outer} className={run.finished ? "" : "nc-playing"}>
      <div ref={inner}>{content}</div>
    </div>
  );
}
