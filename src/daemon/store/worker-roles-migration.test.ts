import { cpSync, mkdtempSync, readdirSync, realpathSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDatabase, type Db } from "./db.ts";
import { DEFAULT_MIGRATIONS_DIR, migrate } from "./migrate.ts";
import { writeMigrationManifest } from "./test-helpers.ts";

let dir: string;
let db: Db | undefined;

beforeEach(() => {
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), "agent-hub-0067-")));
});

afterEach(() => {
  db?.close();
  db = undefined;
  rmSync(dir, { recursive: true, force: true });
});

function migrationsUpTo(version: number): string {
  const target = join(dir, `upto-${version}`);
  cpSync(DEFAULT_MIGRATIONS_DIR, target, { recursive: true });
  for (const name of readdirSync(target)) {
    const v = /^(\d+)_.*\.sql$/.exec(name)?.[1];
    if (v !== undefined && Number(v) > version) unlinkSync(join(target, name));
  }
  writeMigrationManifest(target);
  return target;
}

describe("0067_worker_roles", () => {
  it("upgrades from 0066 cleanly, preserves existing workers and graph steps, and enforces role tables and constraints", () => {
    db = openDatabase(join(dir, "hub.sqlite"));
    migrate(db, migrationsUpTo(66));

    db.run("INSERT INTO pms (id, name, persona, created_at, vendor) VALUES (1, '小林', '- [rule] ok', 10, 'claude')");
    db.run("INSERT INTO pms (id, name, persona, created_at, vendor) VALUES (2, '阿周', '- [rule] ok', 10, 'claude')");
    db.run("INSERT INTO conversations (id, kind, pm_id, title, created_at) VALUES (1, 'pm', 1, 'PM', 10)");
    db.run("INSERT INTO conversations (id, kind, pm_id, title, created_at) VALUES (2, 'worker', 1, 'W', 10)");
    db.run("INSERT INTO conversations (id, kind, pm_id, title, created_at) VALUES (3, 'pm', 2, 'PM2', 10)");
    db.run("INSERT INTO projects (id, name, pm_id, conversation_id, created_at, updated_at) VALUES (1, 'demo', 1, 1, 10, 10)");
    db.run("INSERT INTO projects (id, name, pm_id, conversation_id, created_at, updated_at) VALUES (2, 'other', 2, 3, 10, 10)");
    db.run(
      `INSERT INTO workers (id, project_id, pm_id, pm_conversation_id, worker_conversation_id, title, task, workspace, status, created_at, updated_at)
       VALUES (10, 1, 1, 1, 2, 'existing worker', 'do thing', 'main', 'open', 10, 10)`,
    );
    db.run("INSERT INTO task_graphs (id, pm_id, project_id, conversation_id, title, goal, status, created_at, updated_at) VALUES (1, 1, 1, 1, 'g', 'goal', 'active', 10, 10)");
    db.run(
      `INSERT INTO task_graph_steps (id, graph_id, node_key, title, brief, status, created_at, updated_at)
       VALUES (1, 1, 's1', 'step 1', 'brief', 'pending', 10, 10)`,
    );

    const result = migrate(db);
    expect(result.applied).toContain(67);
    expect(db.get("SELECT worker_group FROM worker_group_labels WHERE worker_id = 10")).toBeUndefined();
    expect(migrate(db).applied).toEqual([]);

    expect(db.get("SELECT worker_id, role_id, role_revision FROM worker_role_assignments WHERE worker_id = 10")).toBeUndefined();
    expect(db.get("SELECT step_id, role FROM task_graph_step_roles WHERE step_id = 1")).toBeUndefined();

    db.run(
      `INSERT INTO worker_roles (id, project_id, name, summary, memory, revision, archived_at, created_at, updated_at)
       VALUES (1, 1, '审查', '只读审查分支', '- [rule] 结论附提交号', 1, NULL, 100, 100)`,
    );
    // Same name allowed in another project.
    db.run(
      `INSERT INTO worker_roles (id, project_id, name, summary, memory, revision, archived_at, created_at, updated_at)
       VALUES (2, 2, '审查', '另一项目审查', '', 1, NULL, 100, 100)`,
    );
    // Duplicate active name in same project fails.
    expect(() =>
      db!.run(
        `INSERT INTO worker_roles (project_id, name, summary, memory, revision, archived_at, created_at, updated_at)
         VALUES (1, '审查', '重复', '', 1, NULL, 101, 101)`,
      ),
    ).toThrow(/UNIQUE/);

    // Archiving frees the active name slot.
    db.run("UPDATE worker_roles SET archived_at = 102 WHERE id = 1");
    db.run(
      `INSERT INTO worker_roles (id, project_id, name, summary, memory, revision, archived_at, created_at, updated_at)
       VALUES (3, 1, '审查', '新审查', '', 1, NULL, 103, 103)`,
    );

    db.run(
      `INSERT INTO worker_role_changes (role_id, revision, actor, session_id, text_before, text_after, summary_before, summary_after, reason, created_at)
       VALUES (1, 1, 'pm', 7, '', '- [rule] 结论附提交号', '', '只读审查分支', '建角色', 100)`,
    );
    expect(() =>
      db!.run(
        `INSERT INTO worker_role_changes (role_id, revision, actor, session_id, text_before, text_after, summary_before, summary_after, reason, created_at)
         VALUES (1, 2, 'worker', NULL, '', '', '', '', NULL, 101)`,
      ),
    ).toThrow(/CHECK/);

    db.run("INSERT INTO worker_role_assignments (worker_id, role_id, role_revision) VALUES (10, 1, 1)");
    db.run("INSERT INTO worker_group_labels (worker_id, worker_group) VALUES (10, 'Release')");
    expect(() =>
      db!.run("INSERT INTO worker_role_assignments (worker_id, role_id, role_revision) VALUES (999, 1, 1)"),
    ).toThrow(/FOREIGN KEY/);
    expect(() =>
      db!.run("UPDATE worker_role_assignments SET role_id = 999 WHERE worker_id = 10"),
    ).toThrow(/FOREIGN KEY/);

    db.run("INSERT INTO task_graph_step_roles (step_id, role) VALUES (1, '审查')");
    expect(db.get("SELECT role FROM task_graph_step_roles WHERE step_id = 1")).toEqual({ role: "审查" });
    expect(db.all("PRAGMA foreign_key_check")).toEqual([]);

    db.close();
    db = openDatabase(join(dir, "hub.sqlite"));
    for (const rollbackVersion of [74, 66, 55]) {
      db.exec(`PRAGMA user_version = ${rollbackVersion}`);
      expect(() => migrate(db!)).not.toThrow();
      expect(db.get("SELECT worker_group FROM worker_group_labels WHERE worker_id = 10")).toEqual({ worker_group: "Release" });
      expect(db.get("SELECT role_id, role_revision FROM worker_role_assignments WHERE worker_id = 10")).toEqual({
        role_id: 1,
        role_revision: 1,
      });
      expect(db.get("SELECT role FROM task_graph_step_roles WHERE step_id = 1")).toEqual({ role: "审查" });
      expect(db.all("PRAGMA foreign_key_check")).toEqual([]);
    }
  });
});
