import { appendFileSync, cpSync, mkdtempSync, readdirSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createLedger } from "../ledger/ledger.ts";
import { installSlotAdmission, SLOT_ADMIT_TRIGGER } from "../ledger/task-graphs/slots.ts";
import { readMigrationAnchor } from "./backup-rotation.ts";
import { openDatabase, type Db } from "./db.ts";
import { DEFAULT_MIGRATIONS_DIR, migrate, userVersion } from "./migrate.ts";
import { openStore } from "./open.ts";
import { insertMigrationWorker, writeMigrationManifest } from "./test-helpers.ts";

it("rolls back the exit schema, preserves the v77 backup and reinstalls the slot trigger without enrolling old Workers", () => {
  const root = mkdtempSync(join(tmpdir(), "bw-exit-upgrade-"));
  const paths = { stateDir: root, dbFile: join(root, "hub.sqlite") };
  const dir = join(root, "migrations");
  const snapshot = (db: Db) => ["workers", "agent_sessions", "messages", "actions", "task_graphs", "task_graph_steps", "task_groups", "task_group_events", "task_group_requests"]
    .map(table => db.all(`SELECT * FROM ${table} ORDER BY rowid`));
  const options = { dataHome: join(root, "data"), pmHomeRoot: join(root, "pms"), osSandboxed: () => true };
  const trigger = (db: Db) => db.get("SELECT sql FROM sqlite_master WHERE type='trigger' AND name=?", SLOT_ADMIT_TRIGGER);
  try {
    cpSync(DEFAULT_MIGRATIONS_DIR, dir, { recursive: true });
    for (const file of readdirSync(dir)) if (Number(file.slice(0, 4)) > 77) unlinkSync(join(dir, file));
    writeMigrationManifest(dir);
    const { db } = openStore(paths, { migrationsDir: dir });
    let before, slot;
    try {
      installSlotAdmission(db);
      insertMigrationWorker(db);
      db.exec(`INSERT INTO task_groups(id,pm_id,name) VALUES(1,1,'G');
        INSERT INTO task_group_events(group_id,kind,at,worker_id,name) VALUES(1,'joined',1,1,'G');
        INSERT INTO task_group_requests(pm_id,request_id,digest,group_id,worker_id) VALUES(1,'original','digest',1,1);
        INSERT INTO messages(conversation_id,session_id,worker_id,sender,kind,text,dedupe_key,status,created_at,updated_at)
          VALUES(2,1,1,'pm','text','Task','pm:worker:1:task','queued',1,1);
        INSERT INTO actions(type,dedupe_key,params,next_attempt_at,created_at,updated_at)
          VALUES('session.send','send','{"sessionId":1,"messageId":1,"source":"pm"}',1,1,1);
        INSERT INTO task_graphs(pm_id,project_id,conversation_id,title,goal,status,created_at,updated_at)
        SELECT pm_id,id,conversation_id,'g','goal','active',1,1 FROM projects;
        INSERT INTO task_graph_steps(graph_id,node_key,title,brief,status,created_at,updated_at)
        SELECT id,'s','Step','Check','pending',1,1 FROM task_graphs`);
      before = snapshot(db);
      slot = trigger(db);
      expect(slot).toBeDefined();
      const file = "0078_worker_exit.sql";
      cpSync(join(DEFAULT_MIGRATIONS_DIR, file), join(dir, file));
      writeMigrationManifest(dir);
      appendFileSync(join(dir, file), "\nSELECT * FROM injected_failure;");
      expect(() => migrate(db, dir)).toThrow(/has sha256/);
      expect(trigger(db)).toEqual(slot);
      writeMigrationManifest(dir);
      expect(() => migrate(db, dir)).toThrow(/injected_failure/);
      expect(userVersion(db)).toBe(77);
      expect(db.all(`SELECT name FROM sqlite_master WHERE name IN
        ('worker_executions','worker_pending_launches','worker_launch_guards','worker_launches_by_execution','worker_executions_by_session')`)).toEqual([]);
      expect(db.get("PRAGMA foreign_keys")).toEqual({ foreign_keys: 1 });
      expect(snapshot(db)).toEqual(before);
      const original = openDatabase(readMigrationAnchor(paths.dbFile)!.backupFile);
      try {
        expect(trigger(original)).toEqual(slot);
        expect(snapshot(original)).toEqual(before);
      } finally { original.close(); }
    } finally {
      db.close();
    }
    const upgraded = openStore(paths);
    try {
      expect(upgraded.migration.applied).toContain(78);
      const backup = openDatabase(upgraded.migration.backupFile!);
      try {
        expect(userVersion(backup)).toBe(77);
        expect(snapshot(backup)).toEqual(before);
      } finally { backup.close(); }
      const current = createLedger(upgraded.db, options);
      try {
        expect(trigger(upgraded.db)).toMatchObject({ sql: expect.stringContaining("worker_resource_holds") });
        expect(snapshot(upgraded.db)).toEqual(before);
        expect(upgraded.db.get("SELECT status FROM task_group_status WHERE id=1")).toEqual({ status: "open" });
        expect(upgraded.db.all("SELECT * FROM worker_history")).toEqual([]);
        expect(upgraded.db.all("SELECT * FROM worker_executions")).toEqual([]);
        expect(upgraded.db.all("SELECT * FROM worker_launch_guards")).toEqual([]);
        expect(upgraded.db.all("SELECT * FROM worker_pending_launches")).toEqual([]);
        expect(upgraded.db.all("SELECT name FROM pragma_index_info('worker_executions_by_session')")).toEqual([{ name: "session_id" }]);
        expect(upgraded.db.all("SELECT name FROM pragma_index_info('worker_launches_by_execution') ORDER BY seqno"))
          .toEqual([{ name: "execution_id" }, { name: "lost" }]);
        expect(upgraded.db.all("PRAGMA foreign_key_check")).toEqual([]);
        expect(upgraded.db.get("PRAGMA integrity_check")).toEqual({ integrity_check: "ok" });
      } finally { current.close(); }
    } finally { upgraded.db.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
