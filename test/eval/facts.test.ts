// Verifies test/eval/facts.ts reads turn counts from the 0058 turns table with pre-0058 fallback.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, describe, expect, it } from "vitest";
import { cacheTurns, countPmTurns, countTopLevelRequests, readMetrics, turnUsageFromSnapshots } from "./facts.ts";
import type { Facts, FactTool, TurnUsage } from "./types.ts";

const root = mkdtempSync(join(tmpdir(), "ah-eval-facts-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function makeFacts(pmSessionIds: number[]): Facts {
  return {
    pmConversationId: 1,
    pmSessionIds,
    startedAt: 1000,
    endedAt: 5000,
    hubCalls: [],
    workers: [],
    graphs: [],
    tools: [],
    messages: [],
    gh: [],
    recorded: [],
    personaChanges: [],
    personaSeen: [],
    injected: [],
    turnUsage: [],
    peers: [],
    workerTools: [],
    memory: { seed: "", final: null },
  };
}

describe("facts turn counting (0058 turns table + pre-0058 fallback)", () => {
  it("prefers the 0058 turns table over legacy session_steps", () => {
    const dbFile = join(root, "v0058.sqlite");
    const db = new DatabaseSync(dbFile);
    try {
      db.exec(`
        CREATE TABLE agent_sessions (id INTEGER PRIMARY KEY, role TEXT, conversation_id INTEGER, token_usage TEXT);
        CREATE TABLE turns (id INTEGER PRIMARY KEY, session_id INTEGER, conversation_id INTEGER, outcome TEXT);
        CREATE TABLE session_steps (id INTEGER PRIMARY KEY, session_id INTEGER, kind TEXT);
        CREATE TABLE messages (id INTEGER PRIMARY KEY, conversation_id INTEGER, sender TEXT, status TEXT);
      `);
      db.exec("INSERT INTO agent_sessions VALUES (10, 'pm', 1, '{\"input\":100,\"output\":20,\"cacheRead\":80,\"cacheWrite\":10}')");
      db.exec("INSERT INTO turns VALUES (1, 10, 1, 'ok'), (2, 10, 1, 'ok'), (3, 10, 1, 'interrupted')");
      db.exec("INSERT INTO session_steps VALUES (1, 10, 'turn_started')");
    } finally {
      db.close();
    }

    expect(countPmTurns(dbFile, 1)).toBe(3);
    const metrics = readMetrics(dbFile, makeFacts([10]));
    expect(metrics.pmTurns).toBe(3);
    expect(metrics.tokens).toEqual({ input: 100, output: 20, cacheRead: 80, cacheWrite: 10 });
  });

  it("falls back to session_steps when pre-0058 ledger lacks the turns table", () => {
    const dbFile = join(root, "legacy.sqlite");
    const db = new DatabaseSync(dbFile);
    try {
      db.exec(`
        CREATE TABLE agent_sessions (id INTEGER PRIMARY KEY, role TEXT, conversation_id INTEGER, token_usage TEXT);
        CREATE TABLE session_steps (id INTEGER PRIMARY KEY, session_id INTEGER, kind TEXT);
        CREATE TABLE messages (id INTEGER PRIMARY KEY, conversation_id INTEGER, sender TEXT, status TEXT);
      `);
      db.exec("INSERT INTO agent_sessions VALUES (20, 'pm', 1, NULL)");
      db.exec("INSERT INTO session_steps VALUES (1, 20, 'turn_started'), (2, 20, 'turn_started')");
    } finally {
      db.close();
    }

    expect(countPmTurns(dbFile, 1)).toBe(2);
    expect(readMetrics(dbFile, makeFacts([20])).pmTurns).toBe(2);
  });
});

const turn = (n: number, cacheRead: number, cacheWrite: number, requests: number, input = 3): TurnUsage => ({ turn: n, at: n * 1000, input, cacheRead, cacheWrite, requests });

describe("per-turn cache reuse gated on single-request turns", () => {
  it("excludes the multi-request turn and the turn after it, and scores turn 4 at hit 1.000 (recorded haiku session)", () => {
    const rows = [turn(1, 12_450, 16_413, 1), turn(2, 117_003, 723, 4), turn(3, 29_586, 36, 1), turn(4, 29_622, 37, 1)];
    const stats = cacheTurns(rows);
    expect(stats.map((s) => s.excluded)).toEqual([false, true, true, false]);
    expect(stats[0]!.hit).toBeNull();
    expect(stats[1]!.hit).toBeNull();
    expect(stats[2]!.hit).toBeNull();
    expect(stats[3]!.hit).toBeCloseTo(1, 3);
    expect(stats[3]!.uncached).toBe(3 + 37);
  });

  it("uses the previous full prompt as written(t-1) when the vendor never reports cacheWrite", () => {
    const stats = cacheTurns([turn(1, 900, 0, 1, 100), turn(2, 1000, 0, 1, 50)]);
    expect(stats[1]!.hit).toBeCloseTo(1, 6);
  });

  it("counts distinct top-level assistant message ids and ignores sidechain and tool result lines", () => {
    const lines = [
      { type: "user", message: { role: "user", content: "hi" } },
      { type: "assistant", message: { id: "msg_1", content: [{ type: "text" }] } },
      { type: "assistant", message: { id: "msg_1", content: [{ type: "tool_use" }] } },
      { type: "user", message: { role: "user", content: [{ type: "tool_result" }] } },
      { type: "assistant", message: { id: "msg_2" } },
      { type: "assistant", isSidechain: true, message: { id: "msg_side" } },
    ];
    expect(countTopLevelRequests(`${lines.map((l) => JSON.stringify(l)).join("\n")}\n{"torn`)).toBe(2);
  });

  it("derives one row per settled window from cumulative snapshots, falling back to tool calls plus one without a transcript", () => {
    const tool = (at: number): FactTool => ({ messageId: at, at, name: "Bash", input: { command: "ls" } });
    const rows = turnUsageFromSnapshots(
      [
        { at: 1000, input: 10, cacheRead: 100, cacheWrite: 50, requests: 1 },
        { at: 2000, input: 15, cacheRead: 260, cacheWrite: 60, requests: 3 },
        { at: 3000, input: 17, cacheRead: 420, cacheWrite: 61, requests: null },
      ],
      [tool(1500), tool(1600), tool(2500), tool(2600)],
    );
    expect(rows).toEqual([
      { turn: 1, at: 1000, input: 10, cacheRead: 100, cacheWrite: 50, requests: 1 },
      { turn: 2, at: 2000, input: 5, cacheRead: 160, cacheWrite: 10, requests: 2 },
      { turn: 3, at: 3000, input: 2, cacheRead: 160, cacheWrite: 1, requests: 3 },
    ]);
  });
});
