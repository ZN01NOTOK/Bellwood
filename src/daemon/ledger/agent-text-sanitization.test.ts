import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { wrapScriptAsPlatformCli } from "../../../test/fake-cli-shim.ts";
import type { SessionStreamDeltaMessage } from "../../shared/api.ts";
import type { DriverEvent, LaunchFiles } from "../../shared/index.ts";
import type { FakeAcpScript } from "../../vendors/_common/acp/fixtures/fake-acp-agent.ts";
import { createAgyAcpDriver } from "../../vendors/agy/acp-config.ts";
import { createPiDriver } from "../../vendors/pi/driver.ts";
import { writeFakePiBinary, type FakePiScript } from "../../vendors/pi/fixtures/fake-pi.ts";
import { createSessionStore } from "../store/index.ts";
import { openTestDb } from "../store/test-helpers.ts";
import { createLedger } from "./index.ts";

const FAKE_ACP_AGENT = fileURLToPath(new URL("../../vendors/_common/acp/fixtures/fake-acp-agent.ts", import.meta.url));
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0)) await fn();
});

function createAcpLedgerHarness(script: FakeAcpScript) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "bw-acp-san-")));
  const cwd = join(dir, "workspace");
  const homeDir = join(dir, "home");
  const stateDir = join(dir, "state");
  const pmHomeRoot = join(dir, "pm-home");
  const dataHome = join(dir, "data-home");
  for (const p of [cwd, homeDir, stateDir, pmHomeRoot, dataHome]) mkdirSync(p, { recursive: true });

  const scriptFile = join(dir, "script.json");
  const logFile = join(dir, "acp.jsonl");
  const promptFile = join(dir, "prompt.md");
  writeFileSync(scriptFile, JSON.stringify(script), "utf8");
  writeFileSync(promptFile, "Follow rules.", "utf8");

  const db = openTestDb();
  const ledger = createLedger(db, { pmHomeRoot, dataHome });
  const created = ledger.createPm({ name: "毕业设计", persona: "", vendor: "agy", folder: cwd });
  const store = createSessionStore(db);
  const row = store.get(created.sessionId)!;

  const streamFrames: SessionStreamDeltaMessage[] = [];
  ledger.onStream((frame) => streamFrames.push(frame));

  const driver = createAgyAcpDriver({
    executablePath: wrapScriptAsPlatformCli(FAKE_ACP_AGENT, dir, "fake-agy"),
    homeDir,
    store,
    idleCloseMs: 60_000,
    interruptGraceMs: 2_000,
    startTimeoutMs: 10_000,
    shutdownGraceMs: 3_000,
    log: () => {},
    prepareLaunch: async (session): Promise<LaunchFiles> => {
      const tmpDir = join(dir, "tmp", String(session.id));
      mkdirSync(tmpDir, { recursive: true });
      return {
        promptFile,
        tmpDir,
        fingerprint: "fp-agy",
        env: { FAKE_ACP_SCRIPT: scriptFile, FAKE_ACP_LOG: logFile, FAKE_ACP_STATE: stateDir },
      };
    },
  });

  const events: DriverEvent[] = [];
  const waiters = new Set<() => void>();
  driver.onEvent((sid, ev) => {
    events.push(ev);
    ledger.applyDriverEvent(sid, ev);
    for (const notify of waiters) notify();
  });

  const waitForTurnEnd = (count = 1): Promise<void> =>
    new Promise((resolve, reject) => {
      const check = () => events.filter((e) => e.type === "turn.ended").length >= count;
      if (check()) return resolve();
      const timer = setTimeout(() => {
        waiters.delete(onEvent);
        reject(new Error(`timed out waiting for ${count} turn.ended events`));
      }, 10_000);
      const onEvent = () => {
        if (!check()) return;
        clearTimeout(timer);
        waiters.delete(onEvent);
        resolve();
      };
      waiters.add(onEvent);
    });

  cleanups.push(async () => {
    await driver.shutdown().catch(() => {});
    await ledger.settleDriverEvents().catch(() => {});
    ledger.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  return {
    db,
    ledger,
    driver,
    sessionId: row.id,
    conversationId: created.conversation.id,
    events,
    streamFrames,
    waitForTurnEnd,
    agentTexts: () =>
      db.all<{ text: string }>(
        "SELECT text FROM messages WHERE conversation_id = ? AND sender = 'agent' AND kind = 'text' ORDER BY id",
        created.conversation.id,
      ).map((r) => r.text),
  };
}

function createPiLedgerHarness(script: FakePiScript) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "bw-pi-san-")));
  const cwd = join(dir, "workspace");
  const agentDir = join(dir, ".pi", "agent");
  const pmHomeRoot = join(dir, "pm-home");
  const dataHome = join(dir, "data-home");
  for (const p of [cwd, agentDir, pmHomeRoot, dataHome]) mkdirSync(p, { recursive: true });

  const promptFile = join(dir, "prompt.md");
  writeFileSync(promptFile, "Follow rules.", "utf8");
  const fake = writeFakePiBinary(dir, script);

  const db = openTestDb();
  const ledger = createLedger(db, { pmHomeRoot, dataHome });
  const created = ledger.createPm({ name: "PiPM", persona: "", vendor: "pi", folder: cwd });
  const store = createSessionStore(db);
  const row = store.get(created.sessionId)!;

  const streamFrames: SessionStreamDeltaMessage[] = [];
  ledger.onStream((frame) => streamFrames.push(frame));

  const driver = createPiDriver({
    executablePath: fake.binPath,
    homeDir: dir,
    store,
    idleCloseMs: 60_000,
    interruptGraceMs: 2_000,
    startTimeoutMs: 10_000,
    shutdownGraceMs: 3_000,
    log: () => {},
    env: {
      FAKE_PI_LOG: fake.logPath,
      FAKE_PI_SCRIPT: fake.scriptPath,
      PI_CODING_AGENT_DIR: agentDir,
    },
    writeScopeSpawn: (base) => ({ ...base, osSandboxed: true }),
    readonlySpawn: (base) => ({ ...base, osSandboxed: true }),
    prepareLaunch: async (session): Promise<LaunchFiles> => {
      const tmpDir = join(dir, "tmp", String(session.id));
      mkdirSync(tmpDir, { recursive: true });
      return {
        promptFile,
        tmpDir,
        fingerprint: "fp-pi",
        env: { PI_CODING_AGENT_DIR: agentDir },
      };
    },
  });

  const events: DriverEvent[] = [];
  const waiters = new Set<() => void>();
  driver.onEvent((sid, ev) => {
    events.push(ev);
    ledger.applyDriverEvent(sid, ev);
    for (const notify of waiters) notify();
  });

  const waitForTurnEnd = (count: number): Promise<void> =>
    new Promise((resolve, reject) => {
      const check = () => events.filter((e) => e.type === "turn.ended").length >= count;
      if (check()) return resolve();
      const timer = setTimeout(() => {
        waiters.delete(onEvent);
        reject(new Error(`timed out waiting for ${count} turn.ended events`));
      }, 10_000);
      const onEvent = () => {
        if (!check()) return;
        clearTimeout(timer);
        waiters.delete(onEvent);
        resolve();
      };
      waiters.add(onEvent);
    });

  cleanups.push(async () => {
    await driver.shutdown().catch(() => {});
    await ledger.settleDriverEvents().catch(() => {});
    ledger.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  return {
    db,
    ledger,
    driver,
    sessionId: row.id,
    conversationId: created.conversation.id,
    events,
    streamFrames,
    waitForTurnEnd,
    agentTexts: () =>
      db.all<{ text: string }>(
        "SELECT text FROM messages WHERE conversation_id = ? AND sender = 'agent' AND kind = 'text' ORDER BY id",
        created.conversation.id,
      ).map((r) => r.text),
  };
}

describe("agent text sanitization and blank-message filtering", () => {
  it("ACP fake agent: skips NUL-only and whitespace-only segments between tool calls while stripping NUL/C0 from normal text and preserving formatting", async () => {
    const h = createAcpLedgerHarness({
      turns: [
        {
          wireEvents: [
            { kind: "tool_call", toolCallId: "tc-1", title: "Read", name: "read_file", status: "in_progress" },
            { kind: "tool_call_update", toolCallId: "tc-1", status: "completed" },
            { kind: "message_chunk", text: "\n\x00\n\x00\n" },
            { kind: "tool_call", toolCallId: "tc-2", title: "Search", name: "grep", status: "in_progress" },
            { kind: "tool_call_update", toolCallId: "tc-2", status: "completed" },
            { kind: "message_chunk", text: "\n\n\n \n \n" },
            { kind: "tool_call", toolCallId: "tc-3", title: "Edit", name: "edit_file", status: "in_progress" },
            { kind: "tool_call_update", toolCallId: "tc-3", status: "completed" },
            { kind: "message_chunk", text: "\n \n \n" },
            { kind: "tool_call", toolCallId: "tc-4", title: "Check", name: "run_command", status: "in_progress" },
            { kind: "tool_call_update", toolCallId: "tc-4", status: "completed" },
            { kind: "message_chunk", text: "  前置\x00" },
            { kind: "message_chunk", text: "正常\x07文字\n\t代码缩进  \n" },
          ],
        },
      ],
    });

    const posted = h.ledger.postUserMessage({ conversationId: h.conversationId, clientId: "c1", text: "检查一下" });
    await h.driver.send(h.sessionId, { messageIds: [posted.messageId], source: "user", text: "检查一下" });
    await h.waitForTurnEnd(1);
    await h.ledger.settleDriverEvents();

    expect(h.agentTexts()).toEqual(["  前置正常文字\n\t代码缩进  \n"]);
    expect(h.ledger.streamPreview(h.sessionId)).toBeUndefined();
    const textFrames = h.streamFrames.filter((f) => f.mode !== "clear");
    expect(textFrames.length).toBeGreaterThan(0);
    for (const frame of textFrames) {
      expect(frame.delta ?? "").not.toMatch(/[\u0000-\u0008\u000b-\u001f]/);
    }
    expect(textFrames[0]!.delta?.trim()).not.toBe("");
  });

  it("ACP fake agent: pure blank/NUL turn creates no text message and emits no stream preview frames", async () => {
    const h = createAcpLedgerHarness({
      turns: [
        {
          wireEvents: [
            { kind: "message_chunk", text: "\n\x00\n\x00\n", messageId: "m1" },
            { kind: "message_chunk", text: "\n \n \n", messageId: "m2" },
          ],
        },
      ],
    });

    const posted = h.ledger.postUserMessage({ conversationId: h.conversationId, clientId: "c1", text: "ping" });
    await h.driver.send(h.sessionId, { messageIds: [posted.messageId], source: "user", text: "ping" });
    await h.waitForTurnEnd(1);
    await h.ledger.settleDriverEvents();

    expect(h.agentTexts()).toEqual([]);
    expect(h.streamFrames).toEqual([]);
    expect(h.ledger.streamPreview(h.sessionId)).toBeUndefined();
  });

  it("ACP fake agent: preserves leading code indentation when whitespace chunk precedes visible text", async () => {
    const h = createAcpLedgerHarness({
      turns: [
        {
          wireEvents: [
            { kind: "message_chunk", text: "    " },
            { kind: "message_chunk", text: "const x = 1;\n\treturn x;" },
          ],
        },
      ],
    });

    const posted = h.ledger.postUserMessage({ conversationId: h.conversationId, clientId: "c1", text: "code" });
    await h.driver.send(h.sessionId, { messageIds: [posted.messageId], source: "user", text: "code" });
    await h.waitForTurnEnd(1);
    await h.ledger.settleDriverEvents();

    expect(h.agentTexts()).toEqual(["    const x = 1;\n\treturn x;"]);
    const streamed = h.streamFrames.filter((f) => f.mode !== "clear").map((f) => f.delta ?? "").join("");
    expect(streamed).toBe("    const x = 1;\n\treturn x;");
  });

  it("non-ACP vendor (Pi RPC): ledger drops NUL-only and whitespace-only messages and strips NUL/C0 from normal text", async () => {
    const h = createPiLedgerHarness({
      turns: [
        { textDeltas: ["\n\x00", "\n\x00\n"], finalText: "\n\x00\n\x00\n" },
        { textDeltas: ["\n\n\n ", "\n \n"], finalText: "\n\n\n \n \n" },
        { textDeltas: ["  正常\x00", "文字\x07\n\t缩进  \n"], finalText: "  正常\x00文字\x07\n\t缩进  \n" },
      ],
    });

    const m1 = h.ledger.postUserMessage({ conversationId: h.conversationId, clientId: "p1", text: "t1" });
    await h.driver.send(h.sessionId, { messageIds: [m1.messageId], source: "user", text: "t1" });
    await h.waitForTurnEnd(1);
    await h.ledger.settleDriverEvents();

    expect(h.agentTexts()).toEqual([]);
    expect(h.streamFrames).toEqual([]);
    expect(h.ledger.streamPreview(h.sessionId)).toBeUndefined();

    const m2 = h.ledger.postUserMessage({ conversationId: h.conversationId, clientId: "p2", text: "t2" });
    await h.driver.send(h.sessionId, { messageIds: [m2.messageId], source: "user", text: "t2" });
    await h.waitForTurnEnd(2);
    await h.ledger.settleDriverEvents();

    expect(h.agentTexts()).toEqual([]);
    expect(h.streamFrames).toEqual([]);
    expect(h.ledger.streamPreview(h.sessionId)).toBeUndefined();

    const m3 = h.ledger.postUserMessage({ conversationId: h.conversationId, clientId: "p3", text: "t3" });
    await h.driver.send(h.sessionId, { messageIds: [m3.messageId], source: "user", text: "t3" });
    await h.waitForTurnEnd(3);
    await h.ledger.settleDriverEvents();

    expect(h.agentTexts()).toEqual(["  正常文字\n\t缩进  \n"]);
    expect(h.ledger.streamPreview(h.sessionId)).toBeUndefined();
    const textFrames = h.streamFrames.filter((f) => f.mode !== "clear");
    expect(textFrames.length).toBeGreaterThan(0);
    expect(textFrames[0]!.delta).toBe("  正常");
    for (const frame of textFrames) {
      expect(frame.delta ?? "").not.toMatch(/[\u0000-\u0008\u000b-\u001f]/);
    }
  });

  it("ledger direct events: clears buffered whitespace stream when a blank agent.text arrives and does not record blank session_steps", () => {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "bw-ledger-san-")));
    const db = openTestDb();
    let now = 10_000;
    const ledger = createLedger(db, { now: () => ++now, pmHomeRoot: dir });
    cleanups.push(async () => {
      ledger.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const pm = ledger.createPm({ name: "PM", persona: "" });
    const workerConvId = Number(
      db.run(
        "INSERT INTO conversations (kind, pm_id, title, created_at) VALUES ('worker', ?, 'W1', ?)",
        pm.pm.id,
        now,
      ).lastInsertRowid,
    );
    const workerSessionId = Number(
      db.run(
        `INSERT INTO agent_sessions (role, conversation_id, pm_id, vendor, vendor_session_id, cwd, add_dirs, generation, status, created_at, updated_at)
         VALUES ('worker', ?, NULL, 'claude', 'w-san', '/tmp', '[]', 1, 'running', ?, ?)`,
        workerConvId,
        now,
        now,
      ).lastInsertRowid,
    );

    const frames: SessionStreamDeltaMessage[] = [];
    ledger.onStream((f) => frames.push(f));

    // Segment 1: whitespace + NUL deltas followed by blank agent.text must leave zero preview and zero rows.
    ledger.applyDriverEvent(workerSessionId, { type: "agent.text_delta", delta: "\n\x00\n", at: ++now });
    expect(ledger.streamPreview(workerSessionId)).toBeUndefined();
    expect(frames).toEqual([]);
    ledger.applyDriverEvent(workerSessionId, { type: "agent.text", uuid: "blank-1", text: "\n\x00\n\x00\n", at: ++now });

    // Segment 2: real text after blank segment must not inherit discarded leading newlines.
    ledger.applyDriverEvent(workerSessionId, { type: "agent.text_delta", delta: "正文", at: ++now });
    expect(ledger.streamPreview(workerSessionId)).toBe("正文");
    ledger.applyDriverEvent(workerSessionId, { type: "agent.text", uuid: "real-1", text: "正文\x01\x08\x0b\x0c\x1f", at: ++now });
    expect(ledger.streamPreview(workerSessionId)).toBeUndefined();

    // Segment 3: resetting an active visible stream to whitespace-only clears the client preview.
    ledger.applyDriverEvent(workerSessionId, { type: "agent.text_delta", delta: "临时", reset: true, at: ++now });
    expect(ledger.streamPreview(workerSessionId)).toBe("临时");
    ledger.applyDriverEvent(workerSessionId, { type: "agent.text_delta", delta: "\n\x00", reset: true, at: ++now });
    expect(ledger.streamPreview(workerSessionId)).toBeUndefined();
    expect(frames.at(-1)?.mode).toBe("clear");

    const rows = db.all<{ text: string }>(
      "SELECT text FROM messages WHERE conversation_id = ? AND sender = 'agent' AND kind = 'text' ORDER BY id",
      workerConvId,
    );
    expect(rows.map((r) => r.text)).toEqual(["正文"]);

    const steps = db.all<{ kind: string; summary: string | null }>(
      "SELECT kind, summary FROM session_steps WHERE session_id = ? ORDER BY id",
      workerSessionId,
    );
    expect(steps).toEqual([{ kind: "text", summary: "正文" }]);
  });
});
