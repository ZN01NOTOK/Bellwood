import { historyText } from "./handover-budget.ts";
import { describe, expect, it } from "vitest";
import {
  generationMark,
  pickRecent,
  pickUserWordsEntriesNewestFirst,
  recentEntriesNewestFirst,
} from "./handover-recent.ts";
import type { RecentMessage } from "./handover-recent.ts";

const m = (id: number, sender: "user" | "agent", text: string, generation = 1): RecentMessage => ({ id, sender, text, generation });

/** 从新到旧，记下被取了几条（看游标有没有停）。 */
function newestFirst(list: RecentMessage[]): { rows: Iterable<RecentMessage>; taken: () => number } {
  let taken = 0;
  const sorted = [...list].sort((a, b) => b.id - a.id);
  return {
    rows: (function* () {
      for (const row of sorted) {
        taken++;
        yield row;
      }
    })(),
    taken: () => taken,
  };
}

describe("pickRecent", () => {
  it("切点之前从新往旧取到上限为止，按时间正序返回；够数就不再往下取", () => {
    const list = [m(1, "user", "aaaa"), m(2, "agent", "bbbb"), m(3, "user", "cccc"), m(4, "agent", "dddd")];
    const { rows, taken } = newestFirst(list);
    const { picked, postCutChars } = pickRecent(rows, 4, 8);
    expect(picked.map((r) => r.text)).toEqual(["cccc", "dddd"]);
    expect(postCutChars).toBe(0);
    expect(taken()).toBe(2);
  });

  it("跨过边界的消息只给出编号", () => {
    const { rows } = newestFirst([m(1, "user", "一二三四五六"), m(2, "agent", "七八")]);
    const { picked, omittedId } = pickRecent(rows, 2, 5);
    expect(omittedId).toBe(1);
    expect(picked.map((r) => r.text)).toEqual(["七八"]);
  });

  it("切点之后的全带，不算在上限里（哪怕自己就超过上限），postCutChars 是它们的字数", () => {
    const { rows } = newestFirst([m(1, "user", "前面的"), m(2, "agent", "切点"), m(3, "user", "之后一"), m(4, "agent", "之后之后之后")]);
    const { picked, postCutChars } = pickRecent(rows, 2, 2);
    expect(picked.map((r) => r.text)).toEqual(["切点", "之后一", "之后之后之后"]);
    expect(postCutChars).toBe(9);
  });

  it("中文一个字算 1（String.length）", () => {
    const { rows } = newestFirst([m(1, "user", "你好"), m(2, "agent", "世界")]);
    expect(pickRecent(rows, 2, 4).picked).toHaveLength(2);
  });

  it("没有消息：空", () => {
    expect(pickRecent([], 0, 100)).toEqual({ picked: [], postCutChars: 0 });
  });
});

describe("recentEntriesNewestFirst", () => {
  it("每条前面标“用户：”“你：”，按从新到旧返回", () => {
    expect(recentEntriesNewestFirst([m(1, "user", "问"), m(2, "agent", "答")])).toEqual([{ messageId: 2, sender: "agent", text: "你：答" }, { messageId: 1, sender: "user", text: "用户：问" }]);
  });

  it("跨代的地方插一行“（这之前是第 N 个会话）”，两代、三代都标", () => {
    const entries = recentEntriesNewestFirst([m(1, "user", "一代", 1), m(2, "agent", "二代", 2), m(3, "user", "还是二代", 2), m(4, "agent", "三代", 3)]);
    expect([...entries].reverse().map(historyText).join("\n\n")).toBe(`用户：一代\n\n${generationMark(1)}\n\n你：二代\n\n用户：还是二代\n\n${generationMark(2)}\n\n你：三代`);
  });

  it("没有：空数组", () => {
    expect(recentEntriesNewestFirst([])).toEqual([]);
  });
});

describe("pickUserWordsEntriesNewestFirst", () => {
  it("只收非空用户消息，带日期与消息号，超单条上限只保留出处，达总上限游标立停", () => {
    const day = Date.UTC(2026, 11, 10, 4, 0, 0);
    const list: RecentMessage[] = [
      { id: 1, sender: "user", text: "更老的消息不应被扫到", generation: 1, createdAt: day },
      { id: 2, sender: "user", text: "超出总上限的旧消息", generation: 1, createdAt: day },
      { id: 3, sender: "agent", text: "模型长回复", generation: 1, createdAt: day },
      { id: 4, sender: "user", text: "   ", generation: 1, createdAt: day },
      { id: 5, sender: "user", text: `前缀😀${"字".repeat(20)}尾巴`, generation: 1, createdAt: day },
      { id: 6, sender: "user", text: "最新一条", generation: 2, createdAt: day },
    ];
    const { rows, taken } = newestFirst(list);
    const entries = pickUserWordsEntriesNewestFirst(rows, 95, 6);
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatch(/^\[\d{4}-\d{2}-\d{2} #6\] 最新一条$/u);
    expect(entries[1]).toMatch(/^\[\d{4}-\d{2}-\d{2} #5\] （长消息已省略，回查用 `hub search --at 5`）$/u);
    // 扫到 id=2 超总上限即停，不继续翻 id=1
    expect(taken()).toBe(5);
  });
});
