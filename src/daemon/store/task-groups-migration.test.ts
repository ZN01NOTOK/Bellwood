import { createLedger } from "../ledger/ledger.ts";
import { createHash } from "node:crypto";
import { COMPLETED_GRAPH_RETENTION_MS } from "../../shared/limits.ts";
import { appendFileSync, mkdirSync, cpSync, mkdtempSync, readdirSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { openDatabase } from "./db.ts";
import { DEFAULT_MIGRATIONS_DIR, migrate, userVersion } from "./migrate.ts";
import { writeMigrationManifest } from "./test-helpers.ts";

function withV75(run: (db: ReturnType<typeof openDatabase>, dir: string, root: string) => void) {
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
    for (const id of [2, 3, 4, 5, 6, 7, 8]) {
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
    run(db, dir, root);
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
}

it("upgrades a v75 ledger after rollback without relabeling messages, changing graphs or merging names", () => {
  withV75((db, dir) => {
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
  });
});

it("upgrades a v76 copy atomically and still recognizes the original flat receipt", () => {
  withV75((original, dir, root) => {
    const stage = (file: string, broken = false) => {
      cpSync(join(DEFAULT_MIGRATIONS_DIR, file), join(dir, file));
      if (broken) appendFileSync(join(dir, file), "\nSELECT * FROM deliberately_missing;");
      writeMigrationManifest(dir);
    };
    stage("0076_task_groups.sql");
    migrate(original, dir);
    const args = { title: "W", task: "Task", requestId: "v76", newGroup: "Export", noWorktree: true };
    const digest = createHash("sha256").update("worker.start").update(JSON.stringify(args, Object.keys(args).sort())).digest("hex");
    original.exec(`INSERT INTO agent_sessions(id,role,conversation_id,pm_id,vendor_session_id,cwd,created_at,updated_at)
        VALUES(1,'pm',1,1,'vs','.',1,1);
      UPDATE workers SET status='open' WHERE id=3;
      DELETE FROM worker_endings WHERE worker_id=3;
      INSERT INTO task_groups(id,pm_id,name) VALUES(1,1,'Export'),(2,1,'Live'),(3,1,'Empty');
      INSERT INTO task_group_events(group_id,kind,at,worker_id,name) VALUES(2,'joined',1,3,'Live');
      INSERT INTO task_group_events(group_id,kind,at,worker_id,name) VALUES(1,'joined',1,2,'Export');`);
    original.run("INSERT INTO task_group_requests VALUES(1,'v76',?,1,2)", digest);
    const path = join(root, "copy.sqlite");
    original.run("VACUUM INTO ?", path);
    const db = openDatabase(path);
    const snapshot = (store: typeof db) => ["task_group_requests", "task_group_events", "task_graphs", "task_graph_steps", "workers", "messages", "actions"]
      .map(t => store.all(`SELECT * FROM ${t} ORDER BY rowid`));
    try {
      stage("0077_work_requests.sql", true);
      expect(() => migrate(db, dir)).toThrow(/deliberately_missing/);
      expect(userVersion(db)).toBe(76);
      expect(snapshot(db)).toEqual(snapshot(original));
      const upgraded = migrate(db);
      expect(upgraded.applied).toContain(77);
      expect(db.all("SELECT id,status FROM task_group_status ORDER BY id")).toEqual([
        { id: 1, status: "closed" }, { id: 2, status: "open" }, { id: 3, status: "closed" },
      ]);
      const backup = openDatabase(upgraded.backupFile!);
      try {
        expect(userVersion(backup)).toBe(76);
        expect(snapshot(backup)).toEqual(snapshot(original));
      } finally { backup.close(); }
      db.exec("UPDATE task_group_status SET status='open' WHERE id=3; PRAGMA user_version=86");
      expect(migrate(db).applied).toContain(87);
      expect(db.get("SELECT status FROM task_group_status WHERE id=3")).toEqual({ status: "open" });
      expect(migrate(db).applied).toEqual([]);
      expect(db.all("PRAGMA foreign_key_check")).toEqual([]);
      expect(db.get("PRAGMA integrity_check")).toEqual({ integrity_check: "ok" });
      expect(() => db.run("INSERT INTO task_group_requests VALUES(1,'bad','digest',NULL,NULL)")).toThrow(/CHECK/);
      const ledger = createLedger(db, { dataHome: root, pmHomeRoot: join(root, "pms"), osSandboxed: () => true });
      try {
        expect(ledger.hubCall(1, "worker.start", args).data.dispatch).toMatchObject({ workerId: 2, groupId: 1, replayed: true });
        expect(snapshot(db)).toEqual(snapshot(original));
      } finally { ledger.close(); }
    } finally { db.close(); }
  });
});

it.each(["before", "after"])("rejects graph Workers when retention runs %s upgrade, even alongside a valid inclusion", timing => {
  withV75((db, _dir, root) => {
    db.exec(`INSERT INTO agent_sessions (id, role, conversation_id, pm_id, vendor_session_id, cwd, created_at, updated_at)
        VALUES (1,'pm',1,1,'vs','.',1,1);
      UPDATE task_graphs SET status='completed',completed_at=1;
      UPDATE task_graph_steps SET status='done',active_worker_id=NULL,worker_ids_json='[3,4,5]';
      INSERT INTO messages(conversation_id,worker_id,sender,kind,text,meta,dedupe_key,created_at,updated_at) VALUES
        (1,3,'system','worker','Done','{"event":"report","workerId":3,"completedStep":true}','report',1,1),
        (4,4,'pm','text','Start','{"navEnriched":true}','pm:worker:4:task',1,1),
        (5,5,'pm','text','Continue',NULL,'pm:worker:5:gate-decide:1:s:abc',1,1);
      UPDATE messages SET text='completedStep: true',meta='{"event":"report","completedStep":"true"}' WHERE worker_id=2;
      INSERT INTO actions(type,dedupe_key,params,status,next_attempt_at,created_at,updated_at) VALUES
        ('worktree.create','2','{"workerId":2}','done',1,1,1),
        ('worktree.sync','6','{"workerId":6}','done',1,1,1),
        ('review.verify','7:1','{"workerId":7,"reportMessageId":1,"turnMessageId":1}','done',1,1,1);
      INSERT INTO task_graphs(id,pm_id,project_id,conversation_id,title,goal,status,created_at,updated_at) VALUES(2,1,1,1,'g','goal','active',1,1);
      INSERT INTO task_graph_steps(id,graph_id,node_key,title,brief,status,created_at,updated_at) VALUES(2,2,'t','Task','Task','pending',1,1);
      INSERT INTO worker_sandbox_approvals(worker_id,pm_id,conversation_id,step_id,vendor,capabilities_json,task_summary,max_time_ms,status,created_at,updated_at)
        VALUES(8,1,1,2,'claude','[]','Task',1000,'rejected',1,1);`);
    const open = () => createLedger(db, { dataHome: root, pmHomeRoot: join(root, "pms"), osSandboxed: () => true });
    if (timing === "after") migrate(db);
    const old = open();
    try {
      expect(old.purgeExpiredRouterAndGraphRecords(1 + COMPLETED_GRAPH_RETENTION_MS).rows).toBe(1);
    } finally { old.close(); }
    expect(db.all("SELECT * FROM task_graph_steps WHERE graph_id=1")).toEqual([]);
    const messages = db.all("SELECT * FROM messages ORDER BY id");
    migrate(db);
    const ledger = open();
    try {
      for (const id of [3, 4, 5, 6, 7, 8]) {
        const args = { newGroup: "Group", requestId: "attempt" };
        expect(() => ledger.hubCall(1, "group.set", { ...args, add: [2, id] })).toThrow(/任务图/);
        expect(() => ledger.hubCall(1, "worker.start", { ...args, title: "B", task: "Work", noWorktree: true, include: [2, id] })).toThrow(/任务图/);
      }
      expect(db.all("SELECT * FROM task_groups")).toEqual([]);
      expect(db.all("SELECT * FROM task_group_events")).toEqual([]);
      expect(db.all("SELECT * FROM task_group_requests")).toEqual([]);
      expect(db.all("SELECT * FROM workers")).toHaveLength(7);
      expect(db.all("SELECT * FROM worker_group_labels")).toHaveLength(2);
      const groupId = ledger.hubCall(1, "group.set", { newGroup: "Group", requestId: "attempt", add: [2] }).data.group.id;
      expect(ledger.taskGroupPage(1, { groupId, workerId: 2 }).items).toMatchObject([{ source: { kind: "unknown" } }]);
      expect(db.all("SELECT * FROM messages ORDER BY id")).toEqual(messages);
    } finally { ledger.close(); }
  });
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
