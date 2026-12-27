import { cpSync, mkdtempSync, readdirSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { WORK_CAPABILITIES } from "../../shared/task-groups.ts";
import { openDatabase } from "./db.ts";
import { DEFAULT_MIGRATIONS_DIR, migrate, userVersion } from "./migrate.ts";
import { writeMigrationManifest } from "./test-helpers.ts";

it("upgrades a v81 ledger with open Workers to the queue table without queueing or rewriting any of them", () => {
  const root = mkdtempSync(join(tmpdir(), "bw-queue-upgrade-"));
  const dir = join(root, "migrations");
  const db = openDatabase(join(root, "hub.sqlite"));
  try {
    cpSync(DEFAULT_MIGRATIONS_DIR, dir, { recursive: true });
    for (const file of readdirSync(dir)) if (Number(file.slice(0, 4)) > 81) unlinkSync(join(dir, file));
    writeMigrationManifest(dir);
    migrate(db, dir);
    expect(userVersion(db)).toBe(81);
    db.exec(`INSERT INTO pms(id,name,persona,created_at,vendor) VALUES(1,'PM','',1,'claude');
      INSERT INTO conversations(id,kind,pm_id,title,created_at) VALUES(1,'pm',1,'PM',1),(2,'worker',1,'W',1);
      INSERT INTO projects(id,name,pm_id,conversation_id,created_at,updated_at) VALUES(1,'Example',1,1,1,1);
      INSERT INTO workers(id,project_id,pm_id,pm_conversation_id,worker_conversation_id,title,task,workspace,status,created_at,updated_at)
        VALUES(2,1,1,1,2,'W','Task','main','open',1,1);`);
    const before = db.all("SELECT * FROM workers");
    const upgraded = migrate(db);
    expect(upgraded.applied).toContain(82);
    expect(upgraded.applied).toContain(83);
    expect(upgraded.applied).toContain(84);
    expect(db.all("SELECT * FROM worker_review_results")).toEqual([]);
    expect(db.all("SELECT * FROM worker_review_requests")).toEqual([]);
    expect(db.all("SELECT * FROM workers")).toEqual(before);
    expect(db.all("SELECT * FROM worker_queue_entries")).toEqual([]);
    expect(db.all("SELECT * FROM worker_history")).toEqual([]);
    expect(() => db.run("INSERT INTO worker_queue_entries(worker_id,project_id,pm_id,name,pending_start) VALUES(2,1,1,'',NULL)")).toThrow(/CHECK/);
    expect(() => db.run("INSERT INTO worker_queue_entries(worker_id,project_id,pm_id,name,pending_start) VALUES(2,1,1,'lab','{')")).toThrow(/CHECK/);
    expect(WORK_CAPABILITIES.workerQueue).toBe(true);
    expect(WORK_CAPABILITIES).toMatchObject({ review: true, takeover: false, resourceClaims: false });
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
