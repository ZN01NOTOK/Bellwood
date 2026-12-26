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

it("bounds details and retains independent rate reservations across suppressed bursts", () => {
  db.run("UPDATE triggers SET max_per_hour = ? WHERE id = 1", TRIGGER_EVENT_WAKE_PER_PM_HOUR + 1);
  db.transaction(() => {
    for (let i = 0; i < TRIGGER_EVENT_WAKE_PER_PM_HOUR; i++) recordTriggerEventRunIn(db, { ...run, sourceId: String(i) });
    for (let i = 0; i < TRIGGER_EVENT_RECEIPTS_MAX + 5; i++) {
      recordTriggerEventRunIn(db, { ...run, sourceId: `skip-${i}`, status: "suppressed", reason: "pm" });
    }
  });
  expect(triggerEventRateLimit(db, 1, 1, true, 101)).toBe("pm");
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
