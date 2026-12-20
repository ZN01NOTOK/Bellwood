import { createLedger } from "../ledger/ledger.ts";
import { appendFileSync, mkdirSync, cpSync, mkdtempSync, readdirSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { openDatabase } from "./db.ts";
import { DEFAULT_MIGRATIONS_DIR, migrate, userVersion } from "./migrate.ts";
import { writeMigrationManifest } from "./test-helpers.ts";

it("upgrades a v75 ledger after rollback without relabeling messages, changing graphs or merging names", () => {
  const root = mkdtempSync(join(tmpdir(), "bw-group-upgrade-"));
  const dir = join(root, "migrations");
  const db = openDatabase(join(root, "hub.sqlite"));
  try {
    cpSync(DEFAULT_MIGRATIONS_DIR, dir, { recursive: true });
    for (const file of readdirSync(dir)) if (Number(file.slice(0, 4)) > 75) unlinkSync(join(dir, file));
    writeMigrationManifest(dir);
    migrate(db, dir);
    db.exec(`INSERT INTO pms(id,name,persona,created_at,vendor) VALUES(1,'PM','',1,'claude'),(2,'Other','',1,'claude');
      INSERT INTO conversations(id,kind,pm_id,title,created_at) VALUES(1,'pm',1,'PM',1);
      INSERT INTO projects(id,name,pm_id,conversation_id,created_at,updated_at) VALUES(1,'Example',1,1,1,1);
      INSERT INTO task_graphs(id,pm_id,project_id,conversation_id,title,goal,status,created_at,updated_at) VALUES(1,1,1,1,'g','goal','active',1,1);`);
    for (const id of [2, 3, 4, 5]) {
      db.run("INSERT INTO conversations(id,kind,pm_id,title,created_at) VALUES(?,'worker',1,'Worker',1)", id);
      db.run(`INSERT INTO workers(id,project_id,pm_id,pm_conversation_id,worker_conversation_id,title,task,workspace,status,created_at,updated_at)
        VALUES(?,1,1,1,?,'W','Task','main','ended',1,1)`, id, id);
      db.run("INSERT INTO worker_endings VALUES(?,1,1)", id);
    }
    db.exec(`INSERT INTO worker_group_labels VALUES(2,'12'),(3,'12');
      INSERT INTO messages(conversation_id,worker_id,sender,kind,text,meta,dedupe_key,created_at,updated_at)
        VALUES(1,2,'system','worker','First','{"event":"report"}','old',1,1);
      INSERT INTO task_graph_steps(graph_id,node_key,title,brief,status,created_at,updated_at,active_worker_id,worker_ids_json)
        VALUES(1,'s','Check','Check','pending',1,1,4,'[5]');`);
    const sample = () => ["workers", "worker_group_labels", "worker_endings", "messages", "task_graphs", "task_graph_steps"]
      .map(t => db.all(`SELECT * FROM ${t} ORDER BY rowid`));
    const before = sample();
    const file = "0076_task_groups.sql";
    cpSync(join(DEFAULT_MIGRATIONS_DIR, file), join(dir, file));
    appendFileSync(join(dir, file), "\nSELECT * FROM deliberately_missing;");
    writeMigrationManifest(dir);
    expect(() => migrate(db, dir)).toThrow(/deliberately_missing/);
    expect(userVersion(db)).toBe(75);
    expect(db.get("SELECT * FROM sqlite_master WHERE name='task_groups'")).toBeUndefined();
    const upgraded = migrate(db);
    expect(upgraded.applied).toContain(76);
    const backup = openDatabase(upgraded.backupFile!);
    try { expect(userVersion(backup)).toBe(75); } finally { backup.close(); }
    expect(sample()).toEqual(before);
    expect(db.all("SELECT * FROM graph_worker_evidence ORDER BY worker_id")).toEqual([{ worker_id: 4 }, { worker_id: 5 }]);
    expect(db.all("SELECT * FROM task_groups")).toEqual([]);
    expect(db.all("PRAGMA foreign_key_check")).toEqual([]);
    expect(migrate(db).applied).toEqual([]);
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("replays a committed start after reopening the file without restoring the worker's old membership", () => {
  const root = mkdtempSync(join(tmpdir(), "bw-group-retry-"));
  const open = () => {
    const db = openDatabase(join(root, "hub.sqlite"));
    migrate(db);
    const ledger = createLedger(db, { dataHome: join(root, "data"), pmHomeRoot: join(root, "pms"), osSandboxed: () => true });
    return { db, ledger, close() { ledger.close(); db.close(); } };
  };
  let store = open();
  try {
    const folder = join(root, "repo");
    mkdirSync(folder);
    const pm = store.ledger.createPm({ name: "PM", persona: "", folder });
    const args = { title: "Initial", task: "Work", newGroup: "Export", requestId: "same-id", noWorktree: true };
    const a = store.ledger.hubCall(pm.sessionId, "worker.start", args).data.worker;
    store.ledger.hubCall(pm.sessionId, "group.set", { groupId: a.taskGroup!.id, remove: [a.id] });
    store.close();
    store = open();
    const replay = store.ledger.hubCall(pm.sessionId, "worker.start", args).data;
    expect(replay.dispatch).toMatchObject({ groupId: a.taskGroup!.id, workerId: a.id, replayed: true });
    expect(replay.worker.taskGroup).toBeUndefined();
    expect(store.db.all("SELECT id FROM workers")).toEqual([{ id: a.id }]);
    expect(store.db.all("SELECT id FROM task_group_events")).toHaveLength(2);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
