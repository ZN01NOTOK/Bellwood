import { copyFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createLedger } from "../src/daemon/ledger/index.ts";
import { migrate } from "../src/daemon/store/migrate.ts";
import { openDatabase, type Db } from "../src/daemon/store/index.ts";
import { writeMigrationManifest } from "../src/daemon/store/test-helpers.ts";
import { parseTriggerClock } from "../src/shared/trigger.ts";

const migrationsDir = fileURLToPath(new URL("../migrations", import.meta.url));
const T = 1_700_000_000_000;

let before74: string;
let root: string;
let db: Db;

function migrationsThrough(version: number) {
  const dir = mkdtempSync(join(tmpdir(), `bellwood-m${version}-`));
  for (const name of readdirSync(migrationsDir)) {
    if (/^\d+_.*\.sql$/u.test(name) && Number.parseInt(name, 10) <= version) copyFileSync(join(migrationsDir, name), join(dir, name));
  }
  writeMigrationManifest(dir);
  return dir;
}

beforeAll(() => { before74 = migrationsThrough(73); });

afterAll(() => rmSync(before74, { recursive: true, force: true }));

afterEach(() => {
  db.close();
  rmSync(root, { recursive: true, force: true });
});

function oldDb(): Db {
  root = mkdtempSync(join(tmpdir(), "bellwood-trigger-migration-"));
  db = openDatabase(join(root, "ledger.sqlite"));
  migrate(db, before74);
  db.exec(`
    INSERT INTO pms (id, name, created_at) VALUES (1, '阿林', 1), (2, '阿周', 1);
    INSERT INTO conversations (id, kind, pm_id, title, created_at) VALUES (1, 'pm', 1, '阿林', 1), (2, 'pm', 2, '阿周', 1);
    INSERT INTO agent_sessions (id, role, conversation_id, pm_id, vendor_session_id, cwd, created_at, updated_at)
      VALUES (1, 'pm', 1, 1, 'v-1', '/tmp', 1, 1), (2, 'pm', 2, 2, 'v-2', '/tmp', 1, 1);
  `);
  return db;
}

function schedule(id: number, over: Record<string, string | number | null> = {}): void {
  const row = {
    id, pm_id: 1, name: `任务${id}`, kind: "daily", at_time: "09:00", every_minutes: null, prompt: `做 ${id}`, enabled: 1,
    next_run_at: T + id, last_run_at: null, last_status: null, last_error: null, last_message_id: null, created_at: id, updated_at: id + 1, ...over,
  };
  db.run(`INSERT INTO schedules (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map(() => "?").join(", ")})`, ...Object.values(row));
}

function watch(id: number, over: Record<string, string | number | null> = {}): void {
  const row = {
    id, pm_id: 1, conversation_id: 1, kind: "once", command: "wait-for-checks", every_ms: null, body: `接着做 ${id}`,
    status: "watching", deadline_at: T + 3_600_000, created_at: T, ...over,
  };
  db.run(`INSERT INTO pm_watches (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map(() => "?").join(", ")})`, ...Object.values(row));
}

function systemMessage(id: number, meta: object, over: { status?: string; dedupeKey?: string } = {}): void {
  db.run(
    "INSERT INTO messages (id, conversation_id, session_id, sender, kind, text, meta, dedupe_key, status, created_at, updated_at) VALUES (?, 1, 1, 'system', 'text', ?, ?, ?, ?, ?, ?)",
    id, `消息 ${id}`, JSON.stringify(meta), over.dedupeKey ?? `k${id}`, over.status ?? "replied", T, T,
  );
}

const upgrade = () => migrate(db, migrationsDir);
const metaOf = (id: number) => JSON.parse(db.get<{ meta: string }>("SELECT meta FROM messages WHERE id = ?", id)!.meta) as Record<string, unknown>;
const triggers = () => db.all<Record<string, unknown>>("SELECT * FROM triggers ORDER BY id");

describe("0074_triggers: schedules", () => {
  it("keeps every id, timing, pause state and last result, and never reuses the id of a deleted schedule", () => {
    oldDb();
    schedule(2);
    schedule(3, { kind: "interval", at_time: null, every_minutes: 45, enabled: 0 });
    schedule(5, { pm_id: 2, at_time: "18:30", last_run_at: T - 5, last_status: "failed", last_error: "断网", last_message_id: 77 });
    schedule(6, { kind: "interval", at_time: null, every_minutes: 10_080 });
    schedule(9);
    db.run("DELETE FROM schedules WHERE id = 9");

    expect(upgrade()).toMatchObject({ from: 73, applied: expect.arrayContaining([74]) });

    expect(triggers()).toMatchObject([
      { id: 2, pm_id: 1, name: "任务2", command: "hub clock --daily 09:00", body: "做 2", enabled: 1, status: "active", once: 0, next_fire_at: T + 2, created_at: 2, updated_at: 3 },
      { id: 3, command: "hub clock --every 45m", enabled: 0, status: "active", next_fire_at: T + 3 },
      { id: 5, pm_id: 2, command: "hub clock --daily 18:30", last_fire_at: T - 5, last_status: "failed", last_error: "断网", last_message_id: 77 },
      { id: 6, command: "hub clock --every 10080m", expires_at: null, graph_id: null, worker_id: null },
    ]);
    for (const row of triggers()) expect(parseTriggerClock(row.command as string)).not.toBeNull();
    const next = db.run("INSERT INTO triggers (pm_id, name, command, body, created_at, updated_at) VALUES (1, 'x', 'y', 'z', 1, 1)").lastInsertRowid;
    expect(Number(next)).toBe(10);
    expect(db.all("SELECT name FROM sqlite_master WHERE name IN ('schedules', 'pm_watches')")).toEqual([]);
    expect(db.all("PRAGMA foreign_key_check")).toEqual([]);
  });

  it("turns old run messages into trigger runs, and trigger show finds them through their old keys", () => {
    oldDb();
    schedule(2, { last_run_at: T, last_status: "sent", last_message_id: 11 });
    systemMessage(10, { event: "schedule.created", scheduleId: 2, name: "任务2" });
    systemMessage(11, { event: "schedule.run", scheduleId: 2, name: "任务2", scheduledAt: T, replyId: 12 }, { dedupeKey: `system:1:schedule.run:2:${T}` });
    db.run("INSERT INTO messages (id, conversation_id, session_id, sender, kind, text, dedupe_key, status, created_at, updated_at) VALUES (12, 1, 1, 'agent', 'text', '昨天合了三个', 'k12', 'replied', ?, ?)", T, T);
    systemMessage(13, { event: "schedule.failed", scheduleId: 2, name: "任务2", messageId: 11, rawReason: "断网" });
    systemMessage(14, { event: "schedule.removed", scheduleId: 4, name: "旧任务" });
    systemMessage(15, { event: "pm.wakeup", scheduleId: 8 });
    upgrade();

    expect(metaOf(10)).toEqual({ event: "trigger.created", triggerId: 2, name: "任务2" });
    expect(metaOf(11)).toEqual({ event: "trigger.fire", triggerId: 2, name: "任务2", firedAt: T, replyId: 12 });
    expect(metaOf(13)).toEqual({ event: "trigger.failed", triggerId: 2, name: "任务2", messageId: 11, rawReason: "断网" });
    expect(metaOf(14)).toEqual({ event: "trigger.removed", triggerId: 4, name: "旧任务" });
    expect(metaOf(15)).toEqual({ event: "pm.wakeup", scheduleId: 8 });

    const shown = createLedger(db, { pmHomeRoot: join(root, "pm-home"), dataHome: join(root, "data") }).hubCall(1, "trigger.show", { triggerId: 2 });
    expect(shown.data.runs).toEqual([{ messageId: 11, firedAt: T, state: "read", replyPreview: "昨天合了三个" }]);
  });
});

describe("0074_triggers: running watches", () => {
  it("moves them next to the schedules without an id clash, keeping body, deadline and link", () => {
    oldDb();
    db.exec(`
      INSERT INTO conversations (id, kind, pm_id, title, created_at) VALUES (3, 'project_group', 1, 'foo', 1);
      INSERT INTO projects (id, name, pm_id, conversation_id, created_at, updated_at) VALUES (1, 'foo', 1, 3, 1, 1);
      INSERT INTO task_graphs (id, conversation_id, project_id, pm_id, title, status, created_at, updated_at) VALUES (7, 1, 1, 1, '图', 'active', 1, 1);
    `);
    for (const id of [2, 3, 5, 6]) schedule(id);
    watch(2, { graph_id: 7 });
    watch(3, { kind: "poll", command: "test -f ready # 等文件", every_ms: 15_000 });
    watch(5, { kind: "timer", command: null, deadline_at: T + 90_000 });
    watch(6, { status: "met" });
    watch(8, { pm_id: 2, conversation_id: 2 });
    db.run("INSERT INTO pm_archives (pm_id, archived_at) VALUES (2, 1)");
    upgrade();

    const rows = triggers();
    expect(rows.map((row) => row.id)).toEqual([2, 3, 5, 6, 7, 8, 9, 10]);
    expect(rows.slice(4)).toMatchObject([
      { name: "原 watch #2", command: "(\nwait-for-checks\n) 1>&2", body: "接着做 2", enabled: 1, once: 1, expires_at: T + 3_600_000, next_fire_at: null, graph_id: 7 },
      { name: "原 watch #3", command: "until (\ntest -f ready # 等文件\n) 1>&2; do sleep 15; done", once: 1 },
      { name: "原 watch #5", command: "hub clock --after 90s", expires_at: null, next_fire_at: T + 90_000, once: 1 },
      { name: "原 watch #8", pm_id: 2, enabled: 0, status: "active" },
    ]);
    expect(db.all("PRAGMA foreign_key_check")).toEqual([]);
  });

  it("keeps a still-valid queued result deliverable and lets an outdated one lapse", () => {
    oldDb();
    watch(1, { status: "met" });
    watch(2, { status: "met", closed_at: T });
    const notice = (watchId: number) => ({ event: "pm.wakeup", source: "task_graph", ref: `w${watchId}`, subject: { kind: "watch.settled", watchId, run: 1 } });
    systemMessage(21, notice(1), { status: "queued" });
    systemMessage(22, notice(2), { status: "queued" });
    systemMessage(23, notice(1));
    upgrade();

    expect(metaOf(21)).not.toHaveProperty("subject");
    expect(metaOf(22)).toHaveProperty("subject");
    expect(metaOf(23)).toHaveProperty("subject");
  });
});

it("runs again from an older user_version without touching what is already there", () => {
  oldDb();
  schedule(2);
  watch(1);
  upgrade();
  const rows = triggers();
  db.exec("PRAGMA user_version = 73");
  upgrade();
  expect(triggers()).toEqual(rows);
  expect(db.all("SELECT seq FROM sqlite_sequence WHERE name = 'triggers'")).toEqual([{ seq: 3 }]);
});

it("upgrades a database that never had a schedule or a watch", () => {
  oldDb();
  upgrade();
  expect(triggers()).toEqual([]);
});

it("upgrades from 85 without changing clocks and keeps check failures until a revision changes", () => {
  oldDb();
  schedule(1);
  const before86 = migrationsThrough(85);
  try {
    migrate(db, before86);
  } finally {
    rmSync(before86, { recursive: true, force: true });
  }
  const clocks = triggers();
  expect(clocks).toMatchObject([{ command: "hub clock --daily 09:00" }]);
  expect(upgrade()).toMatchObject({ from: 85, applied: expect.arrayContaining([86]) });
  expect(triggers()).toEqual(clocks);
  db.exec(`
    INSERT INTO triggers(id, pm_id, name, command, body, created_at, updated_at) VALUES(2, 1, 'Rule', '', 'Inspect', 1, 1);
    INSERT INTO trigger_events(trigger_id, event_json) VALUES(2, '{"kind":"report","check":"inspect"}');
  `);
  const failures = () => db.get("SELECT check_failures FROM trigger_events WHERE trigger_id=2");
  expect(failures()).toEqual({ check_failures: 0 });
  db.exec("UPDATE trigger_events SET check_failures=4 WHERE trigger_id=2");
  db.close();
  db = openDatabase(join(root, "ledger.sqlite"));
  expect(upgrade().applied).toEqual([]);
  const ledger = createLedger(db, { pmHomeRoot: join(root, "pm-home"), dataHome: join(root, "data") });
  try {
    expect(failures()).toEqual({ check_failures: 4 });
    ledger.hubCall(1, "trigger.pause", { triggerId: 2 });
    expect(failures()).toEqual({ check_failures: 0 });
    expect(db.all("PRAGMA foreign_key_check")).toEqual([]);
  } finally {
    ledger.close();
  }
});
