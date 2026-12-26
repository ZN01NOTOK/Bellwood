import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Message } from "../../shared/index.ts";
import { useDesktopStart } from "../desktop-start.ts";
import { REPLY_PLAY } from "../limits.ts";
import { PlaybackRecovery } from "../playback-recovery.ts";
import { createLiveStreamStore } from "../stream-store.ts";
import { makeMessage } from "../test-utils.ts";
import { msOf } from "./glide.ts";
import { holdColumns } from "./lines.ts";
import { nextSpeed } from "./pace.ts";
import { ReplyPlayer } from "./player.ts";
import type { ReplyReader } from "./player.ts";
import { settledLength } from "./settled.ts";

describe("settled text", () => {
  const shown = (text: string) => text.slice(0, settledLength(text));

  it.each([
    ["a word that may go on", "改好了，见 retry", "改好了，见 "],
    ["Chinese as it comes", "改好了，测试", "改好了，测试"],
    ["bold that is open", "先看 **重试这", "先看 "],
    ["bold that is closed", "先看 **重试**，再", "先看 **重试**，再"],
    ["a link that is open", "见 [说明](https://a.b", "见 "],
    ["inline code that is open", "改 `retry 的", "改 "],
    ["the mark of a list alone", "三件事：\n\n- ", "三件事：\n\n"],
    ["a chart until it is closed", "趋势：\n\n```mermaid\ngraph LR\n A-->B\n", "趋势：\n\n"],
    ["whole lines of code", "```ts\nconst a = 1;\nconst b", "```ts\nconst a = 1;\n"],
    ["a table with few rows", "结果：\n\n| a | b |\n| - | - |\n| 1 | 2 |\n", "结果：\n\n"],
  ])("keeps back %s", (_, text, expected) => expect(shown(text)).toBe(expected));

  it("shows a table by whole rows once its columns can be told", () => {
    const rows = "| a | b |\n| - | - |\n" + "| 1 | 2 |\n".repeat(REPLY_PLAY.tableLinesFirst);
    expect(shown(`${rows}| 1 `)).toBe(rows);
  });

  it("never takes back what it showed", () => {
    const text = "先看 **重试**，见 [说明](https://a.b)。\n\n- `a b` 一\n- 二\n\n```ts\nlet a;\nlet b;\n```\n\n完了。";
    let last = "";
    for (let i = 1; i <= text.length; i++) {
      const next = shown(text.slice(0, i));
      expect(text.startsWith(next)).toBe(true);
      if (next.length >= last.length) last = next;
      else expect(last.startsWith(next)).toBe(true);
    }
  });
});

describe("speed", () => {
  const frame = { dtS: 1 / 60, queued: 0, whole: false, peak: 0, hurried: false };

  it("changes little from frame to frame when a lump arrives", () => {
    let speed = 40;
    for (let i = 0; i < 30; i++) {
      const next = nextSpeed({ ...frame, speed, ready: 300 });
      expect(Math.abs(next - speed)).toBeLessThan(3);
      speed = next;
    }
  });

  it("slows down before the last word and never stops ahead of it", () => {
    const end = nextSpeed({ ...frame, speed: 70, ready: 1, whole: true, peak: 70 });
    expect(end).toBeLessThan(20);
    expect(end).toBeGreaterThan(0);
  });

  it("ends soon once the reader is done waiting", () => {
    let [speed, ready, seconds] = [50, 600, 0];
    while (ready > 0 && seconds < 5) {
      speed = nextSpeed({ ...frame, speed, ready, whole: true, hurried: true });
      ready -= speed / 60;
      seconds += 1 / 60;
    }
    expect(seconds).toBeLessThan(1.5);
  });
});

describe("the player of one conversation", () => {
  const reader: ReplyReader = { stream: (text) => text, message: ({ text }: Message) => [text] };
  const text = "改好了，测试全部通过。";
  const start = () => {
    const streams = createLiveStreamStore();
    const player = new ReplyPlayer(reader);
    const leave = player.follow(streams, 1);
    let streamSeq = 0;
    return {
      streams, player, leave,
      write: (delta: string, mode: "reset" | "append" = "reset") => streams.applyStreamEvent({ type: "session.stream", sessionId: 1, conversationId: 1, streamSeq: ++streamSeq, mode, delta }),
      keep: (id: number, said = text, isLive = true) => {
        streams.announce(makeMessage({ id, text: said }), isLive);
        streams.clearConversation(1, 1);
      },
    };
  };
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("goes on with the same text when the message takes over", () => {
    const { player, write, keep } = start();
    write("改好了，");
    const run = player.snapshot().live!;
    expect(run.parts).toEqual(["改好了，"]);
    keep(2);
    expect(player.runOf(2)).toBe(run);
    expect(run).toMatchObject({ parts: [text], settled: text.length, whole: true });
    expect(player.snapshot()).toMatchObject({ isBusy: true, message: 2 });
  });

  it("waits for a message that comes after the stream was cleared", () => {
    const { streams, player, write, keep } = start();
    write("改好了，");
    const run = player.snapshot().live!;
    streams.clearConversation(1, 1);
    vi.advanceTimersByTime(REPLY_PLAY.orphanMs - 100);
    expect(player.snapshot().live).toBe(run);
    keep(2);
    expect(player.runOf(2)).toBe(run);
    vi.advanceTimersByTime(200);
    expect(player.runOf(2)).toBe(run);
  });

  it("lets a stream go whose message never comes", () => {
    const { streams, player, write } = start();
    write("改好了，");
    streams.clearConversation(1, 1);
    vi.advanceTimersByTime(REPLY_PLAY.orphanMs);
    expect(player.snapshot().isBusy).toBe(false);
  });

  it("retires the old message wait when recovery restores the same active stream", () => {
    const { streams, player, write } = start();
    write("改好了，");
    streams.clearConversation(1, 1);
    player.recover();
    streams.applyStreamEvent({ type: "session.stream", sessionId: 1, conversationId: 1, streamSeq: 2, mode: "reset", delta: text }, true);
    vi.advanceTimersByTime(REPLY_PLAY.orphanMs);
    expect(player.snapshot().live?.text).toBe(text);
    streams.clearConversation(1, 1);
    vi.advanceTimersByTime(REPLY_PLAY.orphanMs);
    expect(player.snapshot().isBusy).toBe(false);
  });

  it("plays a message that arrives whole, one after another", () => {
    const { player, keep } = start();
    keep(2);
    keep(3, "第二段。");
    expect(player.snapshot().message).toBe(2);
    expect(player.runOf(3)).not.toBeNull();
  });

  it("shows at once what a recovery brings, and what comes after the reader left", () => {
    const { player, write, keep, leave } = start();
    write("改好了，");
    keep(2, text, false);
    expect(player.runOf(2)).toBeNull();
    expect(player.snapshot().isBusy).toBe(false);
    leave();
    keep(3);
    expect(player.snapshot().isBusy).toBe(false);
  });

  it("shows without a play what was written before the reader came", () => {
    const { streams, player: _, write, leave } = start();
    write("改好了，");
    leave();
    const late = new ReplyPlayer(reader);
    late.follow(streams, 1);
    expect(late.snapshot().live!.recoveredLength).toBe("改好了，".length);
  });

  it("ends the queue on the first draw after JavaScript was paused and stops listening on exit", () => {
    const initial = useDesktopStart.getState();
    useDesktopStart.setState({ look: "new", mobile: false });
    const streams = createLiveStreamStore();
    const recovery = new PlaybackRecovery({}, streams);
    const player = new ReplyPlayer(reader);
    recovery.start();
    const leave = player.follow(streams, 1);
    try {
      player.arrive("a", [text]);
      player.arrive("b", [text]);
      vi.setSystemTime(Date.now() + REPLY_PLAY.awayMs + 1);
      vi.advanceTimersByTime(20);
      expect(player.snapshot().isBusy).toBe(false);
      leave();
      player.arrive("c", [text]);
      document.dispatchEvent(new Event("freeze"));
      expect(player.snapshot().message).toBe("c");
    } finally {
      leave();
      recovery.dispose();
      useDesktopStart.setState(initial, true);
    }
  });

  it("keeps all replay frames before a live append and plays a new reset after reconnect", () => {
    const { streams, player, write } = start();
    write("之前。");
    streams.clearAll();
    write("新的回答。");
    expect(player.snapshot().live!.recoveredLength).toBe(0);
    const push = (delta: string, streamSeq: number, replay: boolean) => streams.applyStreamEvent({
      type: "session.stream", sessionId: 1, conversationId: 1, streamSeq, mode: streamSeq === 3 ? "reset" : "append", delta,
    }, replay);
    push("第一段。", 3, true);
    push("🌲第二段。[链接](https://", 4, true);
    push("example.org) 第三段。", 5, false);
    const run = player.snapshot().live!;
    expect(run.text.slice(0, run.drawLength)).toBe("第一段。🌲第二段。");
    expect(run.settled).toBe(run.text.length);
  });

  it("ends the entire backlog in one update and releases the visible row", () => {
    const { player, keep } = start();
    keep(2);
    keep(3);
    const outer = document.createElement("div");
    const block = document.createElement("div");
    block.appendChild(document.createElement("img")).getBoundingClientRect = () => DOMRect.fromRect({ width: 160, height: 20 });
    const first = player.runOf(2)!;
    const next = player.runOf(3)!;
    player.attach(first, { outer, blocks: () => [block] }, true);
    expect(block.style.visibility).toBe("hidden");
    expect(outer.style.height).toBe("0px");
    const changed = vi.fn();
    player.subscribe(changed);
    player.recover();
    expect(changed).toHaveBeenCalledOnce();
    expect([first.finished, next.finished]).toEqual([true, true]);
    expect([block.style.visibility, outer.style.height]).toEqual(["", ""]);
    expect(player.snapshot()).toMatchObject({ isBusy: false, wasAway: true });
    keep(4);
    expect(player.snapshot()).toMatchObject({ message: 4, wasAway: false });
  });

  it("measures only stable text before revealing a same-frame suffix and keeps that position at handoff", () => {
    const { player, write, keep } = start();
    write("完成，[说明](https://");
    const run = player.snapshot().live!;
    player.recover();
    write("example.org) 新段。", "append");
    expect(run.drawLength).toBe("完成，".length);
    keep(2, run.text);
    expect(player.runOf(2)).toBe(run);
    const block = document.createElement("div");
    const picture = block.appendChild(document.createElement("img"));
    const rect = (width: number) => DOMRect.fromRect({ width, height: 20 });
    block.getBoundingClientRect = () => rect(200);
    picture.getBoundingClientRect = () => rect(48);
    player.attach(run, { outer: document.createElement("div"), blocks: () => [block] }, true);
    expect(run.height).toBe(20);
    expect(block.style.maskImage).not.toContain("90deg");
    expect(run.drawLength).toBe(run.text.length);
    picture.getBoundingClientRect = () => rect(160);
    player.lay(run);
    expect(run.head).toBe(3);
    expect(run.ready).toBe(7);
    expect(block.style.maskImage).toContain("48px, transparent");
    vi.advanceTimersByTime(64);
    expect(run.head).toBeGreaterThan(3);
    expect(run.ready).toBeGreaterThan(0);
    expect(block.style.maskImage).toContain("90deg");
  });

  it("prefers the final text when it replaces a recovered preview before layout", () => {
    const { player, write, keep } = start();
    write("之前的预览。");
    player.recover();
    keep(2);
    expect(player.snapshot().isBusy).toBe(false);
  });

  it("skips the queue ahead of an active stream and takes only later stable increments on repeated recovery", () => {
    const { player, keep, write } = start();
    keep(2);
    keep(3);
    write("前文。");
    player.recover();
    const run = player.snapshot().live!;
    expect(player.snapshot()).toMatchObject({ isBusy: true, message: null });
    expect(run.recoveredLength).toBe(3);
    write("后文。", "append");
    expect(run.drawLength).toBe(3);
    player.recover();
    expect(run.drawLength).toBe(6);
    keep(4, run.text);
    expect(player.snapshot().isBusy).toBe(false);
  });

  it("keeps a newer session open when an earlier saved message arrives", () => {
    const { player, streams } = start();
    streams.applyStreamEvent({ type: "session.stream", sessionId: 3, conversationId: 1, streamSeq: 1, mode: "reset", delta: text });
    const live = player.snapshot().live!;
    streams.announce(makeMessage({ id: 5, sessionId: 1 }), false);
    expect(player.snapshot().live).toBe(live);
    expect(live.recoveredLength).toBe(0);
  });

  it("keeps offscreen cleanup, reduced motion and the size limit on handoff", () => {
    const { player, keep, write } = start();
    keep(2);
    vi.advanceTimersByTime(REPLY_PLAY.awayMs + 100);
    expect(player.snapshot().isBusy).toBe(false);
    write(text);
    keep(3, text.repeat(REPLY_PLAY.maxChars));
    expect(player.snapshot().isBusy).toBe(false);
    vi.stubGlobal("matchMedia", () => ({ matches: true }));
    try {
      keep(4);
      expect(player.snapshot().isBusy).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps a held card still, then releases just the recovered replies", () => {
    const { player } = start();
    player.arrive("first", [text]);
    player.setPace("still");
    player.recover();
    player.arrive("next", [text]);
    vi.advanceTimersByTime(5_000);
    expect(player.snapshot().message).toBe("first");
    player.setPace("even");
    expect(player.snapshot().message).toBe("next");
    expect(player.runOf("first")).toBeNull();
    player.dispose();
    expect(player.snapshot().isBusy).toBe(false);
  });

  it("hurries what is there and what still comes while the work stops, and nothing after that", () => {
    const { player, write, keep } = start();
    write("改好了，");
    player.setStopping(true);
    keep(2);
    keep(3, "还没来得及写完");
    player.setStopping(false);
    keep(4, "下一轮。");
    expect([2, 3, 4].map((id) => player.runOf(id)!.hurried)).toEqual([true, true, false]);
  });

  it("stands still while the reader is about to press something, then goes on with the same text", () => {
    const { player } = start();
    player.arrive("router:1", [text]);
    const run = player.runOf("router:1")!;
    const view = { outer: document.createElement("div"), blocks: () => [] };
    player.setPace("still");
    player.attach(run, view, true);
    vi.advanceTimersByTime(60_000);
    expect(run.finished).toBe(false);
    player.setPace("even");
    vi.advanceTimersByTime(1_000);
    expect(run.finished).toBe(true);
  });

  it("does not play what arrives while every text is simply there", () => {
    const { player } = start();
    player.setPace("whole");
    player.arrive("router:1", [text]);
    expect(player.runOf("router:1")).toBeNull();
  });

  it("starts over when the message is another text than the stream", () => {
    const { player, write, keep } = start();
    write("我再想想");
    keep(2, "改好了。");
    expect(player.runOf(2)!.parts).toEqual(["改好了。"]);
  });
});

it("keeps the columns of a table when the message draws it again", () => {
  const tableOf = (width: number) => {
    const block = document.createElement("div");
    block.innerHTML = "<table><thead><tr><th>a</th><th>b</th></tr></thead></table>";
    for (const head of block.querySelectorAll("th")) Object.defineProperty(head, "offsetWidth", { value: width });
    return block;
  };
  const columns = holdColumns(tableOf(120));
  expect(columns).toEqual([[120, 120]]);
  const again = tableOf(300);
  expect(holdColumns(again, columns)).toEqual(columns);
  expect([...again.querySelectorAll("th")].map((head) => head.style.width)).toEqual(["120px", "120px"]);
});

it("reads a time that a build wrote in seconds", () => {
  expect([msOf("440ms"), msOf(" .44s"), msOf("")]).toEqual([440, 440, 0]);
});
