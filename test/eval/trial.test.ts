import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { osSandboxAvailable } from "../../src/daemon/driver/write-scope.ts";
import { createLedger } from "../../src/daemon/ledger/index.ts";
import { openDatabase } from "../../src/daemon/store/db.ts";
import { migrate } from "../../src/daemon/store/migrate.ts";
import { shortTmp } from "../e2e/harness.ts";
import { sandboxAllowsNestedSandbox } from "../sandbox-probes.ts";
import { ROUTER } from "./isolation.ts";
import { EVAL_SCRIPTED_TRIAL_TIMEOUT_MS } from "./limits.ts";
import { scenarioById } from "./scenarios.ts";
import { SELF_TEST_SCRIPTS } from "./selftest-scripts.ts";
import { advanceQuietSpan, runTrial, trialBusy } from "./trial.ts";

const DAEMON_MAIN = fileURLToPath(new URL("../../src/daemon/main.ts", import.meta.url));
const DAEMON_ENTRY_URL = pathToFileURL(fileURLToPath(new URL("../../src/daemon/entry.ts", import.meta.url))).href;
const canSpawnWorkers = process.platform === "darwin" ? sandboxAllowsNestedSandbox() : osSandboxAvailable();
const useNestedDarwinDaemon = process.platform === "darwin" && !canSpawnWorkers;

const root = mkdtempSync(join(shortTmp(), "ah-eval-trial-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function daemonEntryForTrial(): string {
  if (!useNestedDarwinDaemon) return DAEMON_MAIN;
  const wrapper = join(root, "nested-darwin-daemon.ts");
  // macOS cannot nest sandbox-exec inside a Worker sandbox; strip only the inner sandbox wrapper for ROUTER here.
  writeFileSync(
    wrapper,
    [
      'import childProcess from "node:child_process";',
      'import { syncBuiltinESMExports } from "node:module";',
      'import { homedir } from "node:os";',
      `import { runDaemonProcess } from ${JSON.stringify(DAEMON_ENTRY_URL)};`,
      `const router = ${JSON.stringify(ROUTER)};`,
      "childProcess.spawn = new Proxy(childProcess.spawn, {",
      "  apply(target, receiver, args) {",
      "    const [command, argv, options] = args;",
      '    if (command === "/usr/bin/sandbox-exec" && Array.isArray(argv) && argv[0] === "-p" && argv[2] === router) {',
      "      return Reflect.apply(target, receiver, [router, argv.slice(3), options]);",
      "    }",
      "    return Reflect.apply(target, receiver, args);",
      "  },",
      "});",
      "syncBuiltinESMExports();",
      "await runDaemonProcess({ userHome: homedir() });",
      "",
    ].join("\n"),
  );
  return wrapper;
}

describe("eval trial quiescence", { timeout: EVAL_SCRIPTED_TRIAL_TIMEOUT_MS + 30_000 }, () => {
  it.skipIf(!canSpawnWorkers && !useNestedDarwinDaemon)(
    "waits through Worker setup and PM report respawn before ending s3a-tray even under a short quiet window",
    async () => {
      const scenario = scenarioById("s3a-tray");
      const result = await runTrial({
        scenario,
        version: { label: "repro", commit: "HEAD", daemonMain: daemonEntryForTrial() },
        pm: { mode: "scripted", script: SELF_TEST_SCRIPTS["s3a-tray"].positive },
        project: { kind: "synthetic" },
        workRoot: join(root, "work"),
        resultDir: join(root, "results", "s3a-tray-short-quiet"),
        timings: { trialMs: EVAL_SCRIPTED_TRIAL_TIMEOUT_MS, pollMs: 50, quietMs: 250 },
      });
      expect(result.envError).toBeNull();
      const kindOf = (id: string) => scenario.checks.find((d) => d.id === id)?.kind;
      expect(
        result.checks.filter((c) => (kindOf(c.id) === undefined ? c.status !== "pass" : kindOf(c.id) === "guard" ? c.status === "fail" : false)),
      ).toEqual([]);
      expect(result.metrics.toolCalls).toBe(4);
    },
  );

  it("treats a trial as busy when sessions are idle but the ledger still holds pending work", () => {
    const dbFile = join(root, "trial-busy.sqlite");
    const db = new DatabaseSync(dbFile);
    try {
      db.exec(`
        CREATE TABLE agent_sessions (id INTEGER PRIMARY KEY, status TEXT);
        CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id INTEGER, sender TEXT, meta TEXT, status TEXT);
        INSERT INTO agent_sessions VALUES (1, 'idle');
        INSERT INTO messages VALUES (1, 1, 'system', '{"event":"report"}', 'queued');
      `);
    } finally {
      db.close();
    }
    const idleState = { sessions: [{ activity: "idle", apiRetry: null, rateLimit: null }] };
    expect(trialBusy(idleState, dbFile)).toBe(true);

    const db2 = new DatabaseSync(dbFile);
    try {
      db2.exec("UPDATE messages SET status = 'replied'");
    } finally {
      db2.close();
    }
    expect(trialBusy(idleState, dbFile)).toBe(false);
    expect(trialBusy({ sessions: [{ activity: "working", apiRetry: null, rateLimit: null }] }, dbFile)).toBe(true);
  });

  it("keeps trialBusy true when an idle PM still has active session_background_tasks", async () => {
    const dir = mkdtempSync(join(root, "pm-bg-busy-"));
    const dbFile = join(dir, "hub.sqlite");
    const projDir = join(dir, "repo");
    mkdirSync(projDir, { recursive: true });
    let clock = 20_000;
    const db = openDatabase(dbFile);
    migrate(db);
    const ledger = createLedger(db, { pmHomeRoot: join(dir, "pm-home"), dataHome: join(dir, "data"), now: () => clock });
    try {
      const pm = ledger.createPm({ name: "PM", vendor: "claude", persona: "", folder: projDir });
      const posted = ledger.postUserMessage({ conversationId: pm.conversation.id, clientId: "pm-bg-trial", text: "watch" });
      db.run("UPDATE actions SET status = 'done'");
      ledger.applyDriverEvent(pm.sessionId, { type: "message.delivered", at: ++clock, messageIds: [posted.messageId] });
      ledger.applyDriverEvent(pm.sessionId, { type: "message.processing", at: ++clock, messageIds: [posted.messageId] });
      ledger.applyDriverEvent(pm.sessionId, { type: "turn.started", at: ++clock });
      ledger.applyDriverEvent(pm.sessionId, {
        type: "background.changed",
        at: ++clock,
        count: 1,
        tasks: [{ id: "bg-pm", label: "poll", startedAt: clock }],
      });
      ledger.applyDriverEvent(pm.sessionId, { type: "agent.text", at: ++clock, uuid: "pm-reply", text: "running" });
      ledger.applyDriverEvent(pm.sessionId, {
        type: "turn.ended",
        at: ++clock,
        ok: true,
        interrupted: false,
        messageIds: [posted.messageId],
        durationMs: 10,
      });
      await ledger.settleDriverEvents();

      const busySnap = ledger.snapshot();
      expect(busySnap.sessions.every((s) => s.activity === "idle")).toBe(true);
      expect(trialBusy(busySnap, dbFile)).toBe(true);

      ledger.applyDriverEvent(pm.sessionId, { type: "background.changed", at: ++clock, count: 0, tasks: [] });
      await ledger.settleDriverEvents();
      expect(trialBusy(ledger.snapshot(), dbFile)).toBe(false);
    } finally {
      ledger.close();
      db.close();
    }
  });

  it("requires quietMs to elapse between two idle checks so one slow poll cannot settle early", () => {
    const firstIdle = advanceQuietSpan(null, false, 1_000, 3_000, 1_500);
    expect(firstIdle).toEqual({ quietSince: 3_000, settled: false });

    const tooSoon = advanceQuietSpan(firstIdle.quietSince, false, 4_400, 4_600, 1_500);
    expect(tooSoon).toEqual({ quietSince: 3_000, settled: false });

    const resetOnBusy = advanceQuietSpan(tooSoon.quietSince, true, 5_000, 5_010, 1_500);
    expect(resetOnBusy).toEqual({ quietSince: null, settled: false });

    const confirmed = advanceQuietSpan(firstIdle.quietSince, false, 4_500, 4_520, 1_500);
    expect(confirmed).toEqual({ quietSince: 3_000, settled: true });
  });
});
