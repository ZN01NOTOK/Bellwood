import { cpSync, mkdtempSync, readdirSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  TRIGGER_EVENT_RECEIPTS_MAX, TRIGGER_EVENT_RUNS_MAX, TRIGGER_EVENT_WAKE_PER_PM_HOUR, TRIGGER_RATE_WINDOW_MS,
  TRIGGER_SHOW_RUNS_MAX, TRIGGERS_RETAIN_MS,
} from "../../shared/limits.ts";
import { openDatabase, type Db } from "../store/db.ts";
import { DEFAULT_MIGRATIONS_DIR, migrate } from "../store/migrate.ts";
import { writeMigrationManifest } from "../store/test-helpers.ts";
import { createLedger } from "./index.ts";
import {
  recentTriggerEventRuns, recordTriggerEventRunIn, triggerEventRateLimit, triggerEventRunId, updateTriggerEventRunIn,
  type NewTriggerEventRun,
} from "./trigger-event-runs.ts";
import { activeTriggerEvents, saveTriggerEventIn } from "./trigger-store.ts";

let db: Db;
let root: string;
const run: NewTriggerEventRun = {
  triggerId: 1, pmId: 1, revision: 1, kind: "report", sourceId: "a", delivery: "wake", firedAt: 100, status: "prepared",
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "bw-event-runs-"));
  db = openDatabase(join(root, "lab.sqlite"));
  const dir = join(root, "migrations");
  cpSync(DEFAULT_MIGRATIONS_DIR, dir, { recursive: true });
  for (const file of readdirSync(dir)) if (Number(file.slice(0, 4)) > 85) unlinkSync(join(dir, file));
  writeMigrationManifest(dir);
  migrate(db, dir);
  db.exec(`INSERT INTO pms(id, name, persona, created_at, vendor) VALUES(1,'PM','',1,'claude');
    INSERT INTO triggers(id, pm_id, name, command, body, created_at, updated_at)
    VALUES(2,1,'clock','hub clock --daily 09:00','hello',1,1),(3,1,'external','echo ok','hello',1,1)`);
  const old = db.all("SELECT * FROM triggers ORDER BY id");
  expect(migrate(db).applied).toContain(86);
  expect(db.all("SELECT * FROM triggers ORDER BY id")).toEqual(old);
  db.run("INSERT INTO triggers(id, pm_id, name, command, body, created_at, updated_at) VALUES(1,1,'internal','','hello',1,1)");
  saveTriggerEventIn(db, 1, { kind: "report", role: "dev", roleId: 7, wake: true });
});

afterEach(() => {
  db.close();
  rmSync(root, { recursive: true, force: true });
});

it("keeps event rules out of the command runner and scopes candidates by owner, kind and expiry", () => {
  const ledger = createLedger(db, { now: () => 100, pmHomeRoot: root, dataHome: root });
  expect(ledger.triggers.load().map((rule) => rule.id)).toEqual([2, 3]);
  expect(activeTriggerEvents(db, 1, "report", 100)).toMatchObject([{ revision: 1, event: { roleId: 7 } }]);
  expect(activeTriggerEvents(db, 1, "worker-brief", 100)).toEqual([]);
  expect(activeTriggerEvents(db, 2, "report", 100)).toEqual([]);
  db.run("UPDATE triggers SET expires_at = 100 WHERE id = 1");
  expect(activeTriggerEvents(db, 1, "report", 100)).toEqual([]);
  expect(() => saveTriggerEventIn(db, 2, { kind: "report" })).toThrow();
});

it("rejects replays and stale results, allows cancellation and keeps a new revision distinct", () => {
  const id = recordTriggerEventRunIn(db, run)!;
  expect(triggerEventRunId(db, run)).toBe(id);
  expect(recordTriggerEventRunIn(db, { ...run, firedAt: 101 })).toBeNull();
  expect(recordTriggerEventRunIn(db, { ...run, sourceId: "b" })).not.toBeNull();
  db.run("UPDATE triggers SET revision = 2 WHERE id = 1");
  expect(updateTriggerEventRunIn(db, id, { status: "sent", updatedAt: 102 })).toBe(false);
  expect(updateTriggerEventRunIn(db, id, { status: "cancelled", updatedAt: 102 })).toBe(true);
  expect(recordTriggerEventRunIn(db, { ...run, sourceId: "c" })).toBeNull();
  expect(recordTriggerEventRunIn(db, { ...run, revision: 2 })).not.toBeNull();
  expect(recentTriggerEventRuns(db, 1, 103).map((r) => r.status)).toEqual(["prepared", "prepared", "cancelled"]);
  db.run("DELETE FROM triggers WHERE id = 1");
  expect(db.all("SELECT * FROM trigger_event_runs")).toEqual([]);
});

it("keeps per-rule reservations across suppressed bursts without charging the PM for unqueued runs", () => {
  db.run("UPDATE triggers SET max_per_hour = ? WHERE id = 1", TRIGGER_EVENT_WAKE_PER_PM_HOUR + 1);
  db.transaction(() => {
    for (let i = 0; i < TRIGGER_EVENT_WAKE_PER_PM_HOUR; i++) recordTriggerEventRunIn(db, { ...run, sourceId: String(i) });
    for (let i = 0; i < TRIGGER_EVENT_RECEIPTS_MAX + 5; i++) {
      recordTriggerEventRunIn(db, { ...run, sourceId: `skip-${i}`, status: "suppressed", reason: "pm" });
    }
  });
  expect(triggerEventRateLimit(db, 1, 1, true, 101)).toBeNull();
  expect(triggerEventRateLimit(db, 1, 1, false, 101)).toBeNull();
  db.run("UPDATE triggers SET max_per_hour = 1 WHERE id = 1");
  expect(triggerEventRateLimit(db, 1, 1, false, 101)).toBe("rule");
  expect(triggerEventRateLimit(db, 1, 1, true, 100 + TRIGGER_RATE_WINDOW_MS)).toBeNull();
  expect(recordTriggerEventRunIn(db, { ...run, sourceId: "0" })).toBeNull();
  expect(db.get("SELECT count(detail) AS n, count(*) AS total FROM trigger_event_runs"))
    .toEqual({ n: TRIGGER_EVENT_RUNS_MAX, total: TRIGGER_EVENT_RECEIPTS_MAX + TRIGGER_EVENT_WAKE_PER_PM_HOUR });
  expect(recentTriggerEventRuns(db, 1, 101)).toHaveLength(TRIGGER_SHOW_RUNS_MAX);
  expect(recentTriggerEventRuns(db, 1, 101 + TRIGGERS_RETAIN_MS)).toEqual([]);
});

it("ages out idle and paused runs within the shared maintenance budget", () => {
  const now = TRIGGERS_RETAIN_MS + 101;
  const ledger = createLedger(db, { now: () => now, pmHomeRoot: root, dataHome: root });
  db.run("INSERT INTO triggers(id,pm_id,name,command,body,created_at,updated_at) VALUES(4,1,'paused','','hello',1,1)");
  saveTriggerEventIn(db, 4, { kind: "report" });
  recordTriggerEventRunIn(db, run);
  recordTriggerEventRunIn(db, { ...run, triggerId: 4 });
  recordTriggerEventRunIn(db, { ...run, firedAt: 101, sourceId: "fresh" });
  db.run("UPDATE triggers SET enabled=0 WHERE id=4");
  const rows = () => db.all("SELECT source_id FROM trigger_event_runs ORDER BY id");
  expect(rows()).toHaveLength(3);
  expect(ledger.purgeGrowingTables(now, 1)).toEqual({ rows: 1, more: true });
  expect(rows()).toHaveLength(2);
  expect(ledger.purgeGrowingTables(now, 10)).toEqual({ rows: 1, more: false });
  expect(rows()).toEqual([{ source_id: "fresh" }]);
  expect(ledger.triggers.load().map(rule => rule.id)).toEqual([2, 3]);
  ledger.close();
});

it("clears expired details without losing a late reservation or repeatedly spending the budget on it", () => {
  const now = TRIGGERS_RETAIN_MS + 101;
  const ledger = createLedger(db, { now: () => now, pmHomeRoot: root, dataHome: root });
  db.run("UPDATE triggers SET max_per_hour=1 WHERE id=1");
  const id = recordTriggerEventRunIn(db, { ...run, status: "checking" })!;
  expect(updateTriggerEventRunIn(db, id, { status: "prepared", updatedAt: now })).toBe(true);
  recordTriggerEventRunIn(db, { ...run, sourceId: "new", firedAt: now, status: "suppressed" });
  expect(ledger.purgeGrowingTables(now, 1).rows).toBe(1);
  expect(db.get("SELECT detail FROM trigger_event_runs WHERE id=?", id)).toEqual({ detail: null });
  expect(ledger.purgeGrowingTables(now, 1)).toEqual({ rows: 0, more: false });
  expect(triggerEventRateLimit(db, 1, 1, true, now)).toBe("rule");
  expect(ledger.purgeGrowingTables(now + TRIGGER_RATE_WINDOW_MS + 1, 1).rows).toBe(1);
  expect(triggerEventRunId(db, run)).toBeNull();
  ledger.close();
});
