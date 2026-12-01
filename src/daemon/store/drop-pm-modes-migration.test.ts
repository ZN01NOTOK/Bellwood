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
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), "agent-hub-0065-")));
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

const columnsOf = (d: Db, table: string) => d.all<{ name: string }>(`PRAGMA table_info(${table})`).map((c) => c.name);

describe("0065_drop_pm_modes", () => {
  it("keeps every pms and persona_changes row and drops mode, mode_before, and mode_after", () => {
    db = openDatabase(join(dir, "hub.sqlite"));
    migrate(db, migrationsUpTo(64));
    db.exec(`
      INSERT INTO pms (id, name, mode, persona, created_at, vendor, effort, default_model) VALUES
        (1, '小林', 'manage_only', '- 先讨论', 10, 'claude', NULL, NULL),
        (2, '阿周', 'hands_on', NULL, 20, 'codex', 'high', 'gpt-x');
      INSERT INTO persona_changes (id, pm_id, actor, text_before, text_after, mode_before, mode_after, reason, created_at,
                                   vendor_before, vendor_after, model_before, model_after, effort_before, effort_after) VALUES
        (1, 1, 'pm', '', '- 先讨论', 'manage_only', 'hands_on', '用户要求', 30, 'claude', 'claude', NULL, NULL, NULL, NULL),
        (2, 2, 'user', 'a', 'b', 'hands_on', 'hands_on', NULL, 40, 'claude', 'codex', NULL, 'gpt-x', NULL, 'high');
      INSERT INTO persona_changes (id, pm_id, actor, text_before, text_after, mode_before, mode_after, revert_of, created_at)
        VALUES (3, 1, 'user', '- 先讨论', '', 'hands_on', 'manage_only', 1, 50);
    `);
    const pmsBefore = db.all("SELECT id, name, persona, created_at, vendor, effort, default_model FROM pms ORDER BY id");
    const changesBefore = db.all(
      `SELECT id, pm_id, actor, text_before, text_after, reason, revert_of, created_at, vendor_before, vendor_after,
              model_before, model_after, effort_before, effort_after FROM persona_changes ORDER BY id`,
    );

    migrate(db);

    expect(columnsOf(db, "pms")).not.toContain("mode");
    expect(columnsOf(db, "persona_changes")).not.toContain("mode_before");
    expect(columnsOf(db, "persona_changes")).not.toContain("mode_after");
    expect(db.all("SELECT id, name, persona, created_at, vendor, effort, default_model FROM pms ORDER BY id")).toEqual(pmsBefore);
    expect(
      db.all(
        `SELECT id, pm_id, actor, text_before, text_after, reason, revert_of, created_at, vendor_before, vendor_after,
                model_before, model_after, effort_before, effort_after FROM persona_changes ORDER BY id`,
      ),
    ).toEqual(changesBefore);
    expect(db.all("PRAGMA foreign_key_check")).toEqual([]);
    expect(db.get("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'persona_changes_pm'")).toEqual({ name: "persona_changes_pm" });
    expect(() => db!.run("INSERT INTO persona_changes (pm_id, actor, text_before, text_after, created_at) VALUES (99, 'pm', '', '', 0)")).toThrow(
      /FOREIGN KEY/,
    );
    expect(() => db!.run("INSERT INTO persona_changes (pm_id, actor, text_before, text_after, revert_of, created_at) VALUES (1, 'user', '', '', 999, 0)")).toThrow(
      /FOREIGN KEY/,
    );
  });
});
