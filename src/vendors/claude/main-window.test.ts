import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import type { FakeTurn } from "../../../test/fake-claude/fake-claude.ts";
import { makeHarness } from "../../daemon/driver/test-helpers.ts";
import { mainModelWindow } from "./protocol.ts";

function recorded(turn: number): FakeTurn {
  const lines = readFileSync(`test/fixtures/progress/claude-turn-${turn}.live.jsonl`, "utf8").trim().split("\n");
  const { modelUsage, model_usage_since_last_result, usage } = JSON.parse(lines.pop()!);
  return { steps: lines.map(raw => ({ raw })), modelUsage, model_usage_since_last_result, usage };
}

function assistant(model: string, extra = {}) {
  const content = [{ type: "text", text: "private reply" }];
  const message = { role: "assistant", model, content, usage: { input_tokens: 20 } };
  return { raw: JSON.stringify({ type: "assistant", parent_tool_use_id: null, message, ...extra }) };
}

const large = { contextWindow: 1_000_000 };
const small = { contextWindow: 200_000 };
const input = (id: number) => ({ source: "user" as const, messageIds: [id], text: "private prompt" });

it("reports each main window and logs only the first and changed sizes", async () => {
  const logs: string[] = [];
  const custom = "/private/account@example.com";
  const child = assistant("other", { parent_tool_use_id: "tool" });
  const synthetic = assistant("<synthetic>");
  const modelUsage = { other: large, [custom]: small, "<synthetic>": large };
  const ambiguous = { x: { ...large, canonicalModel: "a" }, y: { canonicalModel: "a" } };
  const turns: FakeTurn[] = [
    recorded(1),
    recorded(2),
    { steps: [child, synthetic], modelUsage },
    { steps: [assistant("other"), assistant(custom), child, synthetic], model_usage_since_last_result: modelUsage },
    { steps: [assistant("a")], modelUsage: ambiguous, model_usage_since_last_result: ambiguous },
    { steps: [assistant("missing")], modelUsage },
    { steps: [assistant("other"), assistant("")], modelUsage },
    { steps: [assistant("other", { agent_id: "child" }), assistant("other", { isReplay: true })], modelUsage },
    { steps: [], result: { isError: true }, modelUsage },
  ];
  const h = makeHarness({ script: { turns }, driver: { log: line => logs.push(line) } });
  try {
    const { id } = h.addSession();
    for (let i = 1; i <= turns.length; i++) {
      await h.driver.send(id, input(i));
      await h.waitFor("turn.ended", e => e.messageIds.includes(i));
    }
    const results = h.of("turn.ended");
    expect(results.map(e => e.mainWindow)).toEqual([1_000_000, 1_000_000, null, 200_000, undefined, undefined, undefined, null, null]);
    expect(results[4]).not.toHaveProperty("mainWindow");
    expect(logs.filter(line => line.includes("mainWindow"))).toEqual([
      `[driver] session ${id}: claude model=claude-sonnet-5-5 mainWindow=1000000 context=21022`,
      `[driver] session ${id}: claude model=custom mainWindow=200000 context=20`,
    ]);
  } finally {
    await h.cleanup();
  }
});

it("discards a late result after a model change and requires a fresh reply on return", async () => {
  const modelUsage = { actual: large };
  const reply = { steps: [assistant("actual")], model_usage_since_last_result: modelUsage };
  const h = makeHarness({ script: { turns: [reply, { steps: [], modelUsage }, reply] } });
  try {
    const { id } = h.addSession({ model: "opus" });
    h.driver.onEvent((_, event) => {
      if (event.type === "agent.text" && !h.of("turn.ended").length) h.store.set(id, { model: "sonnet" });
    });
    await h.driver.send(id, input(1));
    expect((await h.waitFor("turn.ended")).mainWindow).toBeNull();
    h.store.set(id, { model: "opus" });
    await h.driver.send(id, input(2));
    expect((await h.waitFor("turn.ended", undefined, 2)).mainWindow).toBeNull();
    await h.driver.send(id, input(3));
    expect((await h.waitFor("turn.ended", undefined, 3)).mainWindow).toBe(1_000_000);
  } finally {
    await h.cleanup();
  }
});

it("settles a turn from a closing process without using its window", async () => {
  const selfTurn = { afterMs: 0, steps: [assistant("actual")], model_usage_since_last_result: { actual: large } };
  const turns = [{ steps: [assistant("actual")], model_usage_since_last_result: { actual: small }, selfTurn }];
  const h = makeHarness({ script: { turns, ignoreStdinEnd: true } });
  try {
    const { id } = h.addSession();
    h.driver.onEvent((_, event) => {
      if (event.type === "agent.text") h.driver.invalidateAuth();
    });
    await h.driver.send(id, input(1));
    expect(await h.waitFor("turn.ended")).toMatchObject({ ok: true, mainWindow: 200_000 });
    const late = await h.waitFor("turn.ended", undefined, 2);
    expect(late).toMatchObject({ ok: true, interrupted: false, messageIds: [], mainWindow: null });
    expect(h.store.get(id)?.usage.input).toBe(20);
  } finally {
    await h.cleanup();
  }
});

it("does not carry an unfinished reply across process replacement", async () => {
  const turns = [{ steps: [assistant("actual"), { exit: 1 }] }, { steps: [], model_usage_since_last_result: { actual: large } }];
  const h = makeHarness({ script: { turns } });
  try {
    const { id } = h.addSession();
    await h.driver.send(id, input(1));
    await h.waitFor("session.exited");
    expect(h.of("agent.text")).toHaveLength(1);
    await h.driver.send(id, input(2));
    expect((await h.waitFor("turn.ended")).mainWindow).toBeNull();
  } finally {
    await h.cleanup();
  }
});

it("treats incomplete canonical matches as unknown unless an exact key wins", () => {
  const x = { ...large, canonicalModel: "a" };
  for (const contextWindow of [undefined, null, 0, -1, 1.2, "200000", 2 ** 53]) {
    const y = { canonicalModel: "a", contextWindow };
    for (const aliases of [{ x, y }, { y, x }]) {
      expect(mainModelWindow({ modelUsage: aliases, model_usage_since_last_result: aliases }, "a")).toBeUndefined();
      expect(mainModelWindow({ modelUsage: aliases }, "a")).toBeUndefined();
      expect(mainModelWindow({ model_usage_since_last_result: { ...aliases, a: large } }, "a")).toBe(1_000_000);
      expect(mainModelWindow({ model_usage_since_last_result: { a: large, ...aliases } }, "a")).toBe(1_000_000);
    }
  }
});

it("uses the current window and model identity together without filling gaps from history", () => {
  const modelUsage = { a: large, x: { ...large, canonicalModel: "a" } };
  const current = (entries: unknown) => mainModelWindow({ modelUsage, model_usage_since_last_result: entries }, "a");
  expect(current({ a: small })).toBe(200_000);
  expect(current({ a: {} })).toBeUndefined();
  expect(current({ x: { ...large, canonicalModel: "b" } })).toBeUndefined();
  expect(current({ x: modelUsage.x, y: { canonicalModel: "a" } })).toBeUndefined();
  expect(current(null)).toBeUndefined();
});

it("prefers current exact keys, then the smallest canonical match", () => {
  const aliases = { x: { ...large, canonicalModel: "a" }, y: { ...small, canonicalModel: "a" } };
  const modelUsage = { ...aliases, a: large };
  expect(mainModelWindow({ modelUsage }, "a")).toBeUndefined();
  expect(mainModelWindow({ modelUsage, model_usage_since_last_result: aliases }, "a")).toBe(200_000);
  expect(mainModelWindow({ modelUsage, model_usage_since_last_result: {} }, "a")).toBeUndefined();
  expect(mainModelWindow({ model_usage_since_last_result: aliases }, "a")).toBe(200_000);
  for (const contextWindow of [0, -1, 1.2, "1000000", null, 2 ** 53]) {
    expect(mainModelWindow({ model_usage_since_last_result: { ...aliases, a: { contextWindow } } }, "a")).toBeUndefined();
  }
});
