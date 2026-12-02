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
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), "agent-hub-0066-")));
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

describe("0066_memory_audit_state", () => {
  it("creates memory_audit_state with STRICT types, owner_key and finding_count checks, pm_id FK, and index", () => {
    db = openDatabase(join(dir, "hub.sqlite"));
    migrate(db, migrationsUpTo(65));
    db.run("INSERT INTO pms (id, name, persona, created_at, vendor) VALUES (1, '小林', '- [rule] ok', 10, 'claude')");

    const result = migrate(db);
    expect(result.applied).toContain(66);

    db.run(
      `INSERT INTO memory_audit_state (owner_key, pm_id, digest, finding_count, first_seen_at, notified_at, notified_message_id, updated_at)
       VALUES ('pm:1', 1, 'abc', 2, 100, NULL, NULL, 100)`,
    );
    db.run(
      `INSERT INTO memory_audit_state (owner_key, pm_id, digest, finding_count, first_seen_at, notified_at, notified_message_id, updated_at)
       VALUES ('role:5', 1, 'def', 1, 100, 120, 9, 120)`,
    );

    expect(db.get("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'memory_audit_state_pm'")).toEqual({
      name: "memory_audit_state_pm",
    });
    expect(db.all("PRAGMA foreign_key_check")).toEqual([]);

    expect(() =>
      db!.run(
        `INSERT INTO memory_audit_state (owner_key, pm_id, digest, finding_count, first_seen_at, updated_at)
         VALUES ('bad:1', 1, 'x', 1, 100, 100)`,
      ),
    ).toThrow(/CHECK/);
    expect(() =>
      db!.run(
        `INSERT INTO memory_audit_state (owner_key, pm_id, digest, finding_count, first_seen_at, updated_at)
         VALUES ('pm:2', 1, 'x', 0, 100, 100)`,
      ),
    ).toThrow(/CHECK/);
    expect(() =>
      db!.run(
        `INSERT INTO memory_audit_state (owner_key, pm_id, digest, finding_count, first_seen_at, updated_at)
         VALUES ('pm:99', 99, 'x', 1, 100, 100)`,
      ),
    ).toThrow(/FOREIGN KEY/);

    db.exec("PRAGMA user_version = 65");
    expect(() => migrate(db!)).not.toThrow();
    expect(db.all("SELECT owner_key FROM memory_audit_state ORDER BY owner_key")).toEqual([
      { owner_key: "pm:1" },
      { owner_key: "role:5" },
    ]);
  });
});
