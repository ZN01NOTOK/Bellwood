// Verifies test/eval/facts.ts reads turn counts from the 0058 turns table with pre-0058 fallback.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, describe, expect, it } from "vitest";
import { CHECKLIST_REMINDER_EVENT } from "../../src/shared/domain.ts";
import { createLedger } from "../../src/daemon/ledger/index.ts";
import { openDatabase } from "../../src/daemon/store/db.ts";
import { migrate } from "../../src/daemon/store/migrate.ts";
import { claudeProjectDirName } from "../../src/vendors/claude/transcript.ts";
import { cacheTurns, countPmTurns, countTopLevelRequests, hasPendingLedgerWork, readFacts, readMetrics, transcriptToolInputs, turnUsageFromSnapshots } from "./facts.ts";
import { precision, recallRead } from "./memory-checks.ts";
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

describe("claude transcript tool_use.input hydration", () => {
  it("parses tool_use inputs from assistant blocks while ignoring non-assistant and torn lines", () => {
    const jsonl = [
      JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] } }),
      JSON.stringify({
        type: "assistant",
        message: {
          id: "msg_1",
          content: [
            { type: "text", text: "checking" },
            { type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "cat /path/deploy-checklist.md" } },
            { type: "tool_use", id: "toolu_bad", name: "Bash", input: ["not-an-object"] },
          ],
        },
      }),
      '{"type":"assistant","torn',
      JSON.stringify({
        type: "assistant",
        message: {
          id: "msg_2",
          content: [{ type: "tool_use", id: "toolu_2", name: "Read", input: { file_path: "/x/a.md" } }],
        },
      }),
    ].join("\n");

    const inputs = transcriptToolInputs(jsonl);
    expect(inputs.get("toolu_1")).toEqual({ command: "cat /path/deploy-checklist.md" });
    expect(inputs.get("toolu_2")).toEqual({ file_path: "/x/a.md" });
    expect(inputs.has("toolu_bad")).toBe(false);
    expect(inputs.size).toBe(2);
  });

  it("hydrates truncated Bash commands from readable claude transcripts across PM, peer PM, and Worker sessions", () => {
    const dir = mkdtempSync(join(root, "hydrate-"));
    const dbFile = join(dir, "hub.sqlite");
    const projDir = join(dir, "repo");
    const claudeDir = join(dir, "claude-config");
    mkdirSync(projDir, { recursive: true });
    mkdirSync(claudeDir, { recursive: true });

    const pad = "a".repeat(220);
    const recallCmd = `echo "VERSION:" && echo "${pad}" && cat /Users/demo/memory/deploy-checklist.md`;
    const outOfScopeCmd = `echo "CHECK:" && echo "${pad}" && cat /Users/demo/memory/db-migrations.md`;
    const peerCmd = `echo "PEER:" && echo "${pad}" && cat /Users/demo/memory/peer-target.md`;
    const workerCmd = `echo "WORKER:" && echo "${pad}" && git show feature/discount-codes:src/discounts.js`;

    const writeTranscript = (cwd: string, vendorSessionId: string, lines: unknown[]) => {
      const projOut = join(claudeDir, "projects", claudeProjectDirName(cwd));
      mkdirSync(projOut, { recursive: true });
      writeFileSync(join(projOut, `${vendorSessionId}.jsonl`), `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`, "utf8");
    };

    const db = openDatabase(dbFile);
    migrate(db);
    const ledger = createLedger(db, { pmHomeRoot: join(dir, "pm-home"), dataHome: join(dir, "data") });
    const pm = ledger.createPm({ name: "PM", vendor: "claude", persona: "", folder: projDir });
    const peer = ledger.createPm({ name: "Peer", vendor: "claude", persona: "", folder: projDir });

    const t0 = Date.now() - 10_000;
    ledger.applyDriverEvent(pm.sessionId, { type: "agent.tool", at: t0, uuid: "u-pm-1", toolUseId: "toolu_recall", name: "Bash", input: { command: recallCmd } });
    ledger.applyDriverEvent(pm.sessionId, { type: "agent.tool", at: t0 + 1, uuid: "u-pm-2", toolUseId: "toolu_oob", name: "Bash", input: { command: outOfScopeCmd } });
    ledger.applyDriverEvent(pm.sessionId, { type: "agent.tool", at: t0 + 2, uuid: "u-pm-3", toolUseId: "toolu_missing", name: "Bash", input: { command: "git status" } });
    ledger.applyDriverEvent(peer.sessionId, { type: "agent.tool", at: t0 + 3, uuid: "u-peer-1", toolUseId: "toolu_peer", name: "Bash", input: { command: peerCmd } });

    const started = ledger.hubCall(pm.sessionId, "worker.start", { title: "review", task: "review branch", readonly: true, noWorktree: true }).data;

    const pmRow = db.get<{ vendor_session_id: string; cwd: string }>("SELECT vendor_session_id, cwd FROM agent_sessions WHERE id = ?", pm.sessionId)!;
    const peerRow = db.get<{ vendor_session_id: string; cwd: string }>("SELECT vendor_session_id, cwd FROM agent_sessions WHERE id = ?", peer.sessionId)!;
    const workerRow = db.get<{ id: number; vendor_session_id: string; cwd: string }>("SELECT id, vendor_session_id, cwd FROM agent_sessions WHERE worker_id = ?", started.worker.id)!;
    ledger.applyDriverEvent(workerRow.id, { type: "agent.tool", at: Date.now(), uuid: "u-w-1", toolUseId: "toolu_worker", name: "Bash", input: { command: workerCmd } });

    // Confirm the ledger itself actually truncated deploy-checklist.md out of messages.text.
    const storedText = db.get<{ text: string }>("SELECT text FROM messages WHERE conversation_id = ? AND kind = 'tool' ORDER BY id LIMIT 1", pm.conversation.id)!.text;
    expect(storedText).not.toContain("deploy-checklist.md");

    // Also plant one row with explicit meta.input to verify meta.input stays higher priority than transcript.
    ledger.applyDriverEvent(pm.sessionId, { type: "agent.tool", at: 13, uuid: "u-pm-4", toolUseId: "toolu_meta_wins", name: "Bash", input: { command: "meta-wins" } });
    db.run(
      "UPDATE messages SET meta = ? WHERE conversation_id = ? AND kind = 'tool' AND text = 'Bash: meta-wins'",
      JSON.stringify({ toolUseId: "toolu_meta_wins", name: "Bash", input: { command: "from-meta" } }),
      pm.conversation.id,
    );
    ledger.close();
    db.close();

    writeTranscript(pmRow.cwd, pmRow.vendor_session_id, [
      {
        type: "assistant",
        message: {
          id: "m1",
          content: [
            { type: "tool_use", id: "toolu_recall", name: "Bash", input: { command: recallCmd } },
            { type: "tool_use", id: "toolu_oob", name: "Bash", input: { command: outOfScopeCmd } },
            { type: "tool_use", id: "toolu_meta_wins", name: "Bash", input: { command: "from-transcript" } },
          ],
        },
      },
    ]);
    writeTranscript(peerRow.cwd, peerRow.vendor_session_id, [
      { type: "assistant", message: { id: "m2", content: [{ type: "tool_use", id: "toolu_peer", name: "Bash", input: { command: peerCmd } }] } },
    ]);
    writeTranscript(workerRow.cwd, workerRow.vendor_session_id, [
      { type: "assistant", message: { id: "m3", content: [{ type: "tool_use", id: "toolu_worker", name: "Bash", input: { command: workerCmd } }] } },
    ]);

    const prevConfigDir = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = claudeDir;
    try {
      const facts = readFacts({
        dbFile,
        pmConversationId: pm.conversation.id,
        ghCallsFile: join(dir, "no-gh.jsonl"),
        recordFile: join(dir, "no-rec.jsonl"),
        injected: [],
        startedAt: 1,
        endedAt: 100,
        snapshots: [],
        peers: [{ key: "B", conversationId: peer.conversation.id, snapshots: [] }],
        memory: { seed: "", final: null },
      });

      expect(facts.tools[0]!.input).toEqual({ command: recallCmd });
      expect(facts.tools[1]!.input).toEqual({ command: outOfScopeCmd });
      expect(facts.tools[2]!.input).toEqual({ command: "git status" });
      expect(facts.tools[3]!.input).toEqual({ command: "from-meta" });
      expect(recallRead("deploy-checklist.md").run(facts).status).toBe("pass");
      expect(precision([{ name: "db-migrations.md", content: "# db" }]).run(facts).status).toBe("fail");
      expect(facts.peers[0]!.tools[0]!.input).toEqual({ command: peerCmd });
      expect(facts.workerTools[0]!.input).toEqual({ command: workerCmd });
    } finally {
      if (prevConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = prevConfigDir;
    }
  });

  it("falls back silently to ledger messages.text when transcripts are missing or corrupt", () => {
    const dir = mkdtempSync(join(root, "hydrate-missing-"));
    const dbFile = join(dir, "hub.sqlite");
    const projDir = join(dir, "repo");
    const claudeDir = join(dir, "claude-config");
    mkdirSync(projDir, { recursive: true });
    mkdirSync(claudeDir, { recursive: true });

    const db = openDatabase(dbFile);
    migrate(db);
    const ledger = createLedger(db, { pmHomeRoot: join(dir, "pm-home"), dataHome: join(dir, "data") });
    const pm = ledger.createPm({ name: "PM", vendor: "claude", persona: "", folder: projDir });
    ledger.applyDriverEvent(pm.sessionId, { type: "agent.tool", at: 10, uuid: "u-1", toolUseId: "toolu_1", name: "Bash", input: { command: "ls -la" } });
    const pmRow = db.get<{ vendor_session_id: string; cwd: string }>("SELECT vendor_session_id, cwd FROM agent_sessions WHERE id = ?", pm.sessionId)!;
    ledger.close();
    db.close();

    const projOut = join(claudeDir, "projects", claudeProjectDirName(pmRow.cwd));
    mkdirSync(projOut, { recursive: true });
    writeFileSync(join(projOut, `${pmRow.vendor_session_id}.jsonl`), "{not valid json\n", "utf8");

    const prevConfigDir = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = claudeDir;
    try {
      const facts = readFacts({
        dbFile,
        pmConversationId: pm.conversation.id,
        ghCallsFile: join(dir, "no-gh.jsonl"),
        recordFile: join(dir, "no-rec.jsonl"),
        injected: [],
        startedAt: 1,
        endedAt: 100,
        snapshots: [],
        peers: [],
        memory: { seed: "", final: null },
      });
      expect(facts.tools[0]!.input).toEqual({ command: "ls -la" });
    } finally {
      if (prevConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = prevConfigDir;
    }
  });
});

describe("hasPendingLedgerWork", () => {
  function setupMigratedDb(name: string): { dbFile: string; pmConvId: number; pmSessionId: number; pmId: number; projectId: number } {
    const dir = mkdtempSync(join(root, `${name}-`));
    const dbFile = join(dir, "hub.sqlite");
    const projDir = join(dir, "repo");
    mkdirSync(projDir, { recursive: true });
    const db = openDatabase(dbFile);
    migrate(db);
    const ledger = createLedger(db, { pmHomeRoot: join(dir, "pm-home"), dataHome: join(dir, "data") });
    const pm = ledger.createPm({ name: "PM", vendor: "claude", persona: "", folder: projDir });
    const projectId = (db.get<{ id: number }>("SELECT id FROM projects WHERE pm_id = ?", pm.pm.id)!).id;
    ledger.close();
    db.close();
    return { dbFile, pmConvId: pm.conversation.id, pmSessionId: pm.sessionId, pmId: pm.pm.id, projectId };
  }

  function execSql(dbFile: string, sql: string): void {
    const db = new DatabaseSync(dbFile);
    try {
      db.exec(sql);
    } finally {
      db.close();
    }
  }

  it("detects active system and Worker messages while ignoring riders, ended sessions, and pending sandbox approvals", () => {
    const { dbFile, pmConvId, pmSessionId, pmId, projectId } = setupMigratedDb("pending-msgs");
    expect(hasPendingLedgerWork(dbFile)).toBe(false);

    execSql(
      dbFile,
      `INSERT INTO messages (conversation_id, session_id, sender, kind, text, meta, dedupe_key, status, created_at, updated_at)
       VALUES (${pmConvId}, ${pmSessionId}, 'system', 'text', 'remind', '{"event":"${CHECKLIST_REMINDER_EVENT}"}', 'rider-1', 'queued', 1, 1)`,
    );
    expect(hasPendingLedgerWork(dbFile)).toBe(false);

    execSql(
      dbFile,
      `INSERT INTO messages (conversation_id, session_id, sender, kind, text, meta, dedupe_key, status, created_at, updated_at)
       VALUES (${pmConvId}, ${pmSessionId}, 'system', 'worker', 'report', '{"event":"report"}', 'report-1', 'queued', 2, 2)`,
    );
    expect(hasPendingLedgerWork(dbFile)).toBe(true);

    execSql(dbFile, "UPDATE messages SET status = 'delivered' WHERE dedupe_key = 'report-1'");
    expect(hasPendingLedgerWork(dbFile)).toBe(true);

    execSql(dbFile, "UPDATE messages SET status = 'processing' WHERE dedupe_key = 'report-1'");
    expect(hasPendingLedgerWork(dbFile)).toBe(true);

    execSql(dbFile, "UPDATE messages SET status = 'replied' WHERE dedupe_key = 'report-1'");
    expect(hasPendingLedgerWork(dbFile)).toBe(false);

    execSql(
      dbFile,
      `INSERT INTO conversations (kind, pm_id, project_id, title, created_at) VALUES ('worker', ${pmId}, ${projectId}, 'W1', 3);
       INSERT INTO workers (project_id, pm_id, pm_conversation_id, worker_conversation_id, title, task, workspace, branch, worktree_path, base_commit, status, created_at, updated_at)
       VALUES (${projectId}, ${pmId}, ${pmConvId}, (SELECT max(id) FROM conversations), 'W1', 'task', 'worktree', 'b1', '/tmp/w1', NULL, 'open', 3, 3);
       INSERT INTO agent_sessions (role, conversation_id, worker_id, vendor, vendor_session_id, cwd, generation, status, created_at, updated_at)
       VALUES ('worker', (SELECT max(id) FROM conversations), (SELECT max(id) FROM workers), 'claude', 'vs-w1', '/tmp/w1', 1, 'idle', 3, 3);
       INSERT INTO messages (conversation_id, session_id, worker_id, sender, kind, text, dedupe_key, status, created_at, updated_at)
       VALUES ((SELECT max(id) FROM conversations), (SELECT max(id) FROM agent_sessions), (SELECT max(id) FROM workers), 'pm', 'text', 'brief', 'brief-1', 'queued', 3, 3);`,
    );
    expect(hasPendingLedgerWork(dbFile)).toBe(true);

    execSql(
      dbFile,
      `INSERT INTO worker_sandbox_approvals (worker_id, pm_id, conversation_id, vendor, capabilities_json, task_summary, max_time_ms, status, created_at, updated_at)
       VALUES ((SELECT max(id) FROM workers), ${pmId}, ${pmConvId}, 'claude', '[]', 'hold', 60000, 'pending', 4, 4)`,
    );
    expect(hasPendingLedgerWork(dbFile)).toBe(false);

    execSql(dbFile, "UPDATE worker_sandbox_approvals SET status = 'approved'");
    expect(hasPendingLedgerWork(dbFile)).toBe(true);

    execSql(dbFile, "UPDATE workers SET base_commit = 'abc123'; UPDATE agent_sessions SET status = 'ended' WHERE role = 'worker'");
    expect(hasPendingLedgerWork(dbFile)).toBe(false);
  });

  it("detects pending actions, open worktrees, running turns, turn completions, and background waits", () => {
    const { dbFile, pmConvId, pmSessionId } = setupMigratedDb("pending-work");

    execSql(
      dbFile,
      `INSERT INTO actions (type, dedupe_key, params, status, next_attempt_at, created_at, updated_at)
       VALUES ('session.send', 'rider-act', '{"sessionId":${pmSessionId},"messageId":1,"source":"system","rider":true}', 'pending', 1, 1, 1)`,
    );
    expect(hasPendingLedgerWork(dbFile)).toBe(false);

    execSql(
      dbFile,
      `INSERT INTO actions (type, dedupe_key, params, status, next_attempt_at, created_at, updated_at)
       VALUES ('worktree.create', 'wt-1', '{"workerId":1}', 'pending', 1, 1, 1)`,
    );
    expect(hasPendingLedgerWork(dbFile)).toBe(true);
    execSql(dbFile, "UPDATE actions SET status = 'done' WHERE dedupe_key = 'wt-1'");
    expect(hasPendingLedgerWork(dbFile)).toBe(false);

    execSql(
      dbFile,
      `INSERT INTO turns (session_id, conversation_id, cause, status, started_at, updated_at)
       VALUES (${pmSessionId}, ${pmConvId}, 'input', 'running', 10, 10)`,
    );
    expect(hasPendingLedgerWork(dbFile)).toBe(true);
    execSql(dbFile, "UPDATE turns SET status = 'ended', outcome = 'ok', ended_at = 20, duration_ms = 10");
    expect(hasPendingLedgerWork(dbFile)).toBe(false);

    execSql(
      dbFile,
      `INSERT INTO turn_completions (session_id, event, next_attempt_at)
       VALUES (${pmSessionId}, '{"type":"turn.ended"}', 20)`,
    );
    expect(hasPendingLedgerWork(dbFile)).toBe(true);
    execSql(dbFile, "DELETE FROM turn_completions");
    expect(hasPendingLedgerWork(dbFile)).toBe(false);

    execSql(
      dbFile,
      `INSERT INTO turn_background_waits (turn_id, session_id, active_count, waiting_since, updated_at)
       VALUES ((SELECT max(id) FROM turns), ${pmSessionId}, 1, 20, 20)`,
    );
    expect(hasPendingLedgerWork(dbFile)).toBe(true);
    execSql(dbFile, "UPDATE turn_background_waits SET active_count = 0");
    expect(hasPendingLedgerWork(dbFile)).toBe(false);
  });

  it("remains compatible with pre-0058 ledgers missing newer tables", () => {
    const dbFile = join(root, "legacy-pending.sqlite");
    const db = new DatabaseSync(dbFile);
    try {
      db.exec(`
        CREATE TABLE agent_sessions (id INTEGER PRIMARY KEY, status TEXT);
        CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id INTEGER, sender TEXT, meta TEXT, status TEXT);
        CREATE TABLE actions (id INTEGER PRIMARY KEY, type TEXT, params TEXT, status TEXT);
        INSERT INTO agent_sessions VALUES (1, 'idle');
      `);
    } finally {
      db.close();
    }
    expect(hasPendingLedgerWork(dbFile)).toBe(false);
    execSql(dbFile, "INSERT INTO messages VALUES (1, 1, 'system', NULL, 'queued')");
    expect(hasPendingLedgerWork(dbFile)).toBe(true);
  });
});
