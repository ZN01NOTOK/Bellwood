import { spawnSync } from "node:child_process";
import { appendFileSync, copyFileSync, cpSync, mkdtempSync, readdirSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MAX_DB_BACKUPS } from "../../shared/limits.ts";
import { blocksWorkerCleanup, createExitEvidence } from "../ledger/workers/exit-evidence.ts";
import { readMigrationAnchor } from "./backup-rotation.ts";
import { openDatabase } from "./db.ts";
import type { Db } from "./db.ts";
import { DEFAULT_MIGRATIONS_DIR, MIGRATION_MANIFEST, loadMigrations, migrate, migrationChecksum, userVersion } from "./migrate.ts";
import { insertMigrationWorker, writeMigration, writeMigrationManifest } from "./test-helpers.ts";

let dir: string;
let db: Db | undefined;

beforeEach(() => {
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), "agent-hub-migrate-")));
});

afterEach(() => {
  db?.close();
  db = undefined;
  rmSync(dir, { recursive: true, force: true });
});

const tableExists = (d: Db, name: string) => d.get("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?", name) !== undefined;

function releasedMigrations(upTo: number): string {
  const target = join(dir, `release-${upTo}`);
  cpSync(DEFAULT_MIGRATIONS_DIR, target, { recursive: true });
  for (const name of readdirSync(target)) {
    const version = /^(\d+)_.*\.sql$/.exec(name)?.[1];
    if (version !== undefined && Number(version) > upTo) unlinkSync(join(target, name));
  }
  writeMigrationManifest(target);
  return target;
}

describe("migration set integrity", () => {
  it("the repository's migrations match the manifest and are numbered 1 to N without gaps", () => {
    const versions = loadMigrations(DEFAULT_MIGRATIONS_DIR).map((m) => m.version);
    expect(versions).toEqual(versions.map((_, i) => i + 1));
  });

  it("an upgrade missing a middle migration stops before touching the database and applies it once the file is back", () => {
    db = openDatabase(join(dir, "hub.sqlite"));
    expect(migrate(db, releasedMigrations(43)).to).toBe(43);

    const shipped = join(dir, "shipped");
    cpSync(DEFAULT_MIGRATIONS_DIR, shipped, { recursive: true });
    unlinkSync(join(shipped, "0044_capability_scopes.sql"));
    expect(() => migrate(db!, shipped)).toThrow(/0044_capability_scopes\.sql is missing/);
    expect(userVersion(db)).toBe(43);
    expect(tableExists(db, "turn_completions")).toBe(false);
    expect(readdirSync(dir).filter((name) => name.includes(".bak-"))).toEqual([]);

    copyFileSync(join(DEFAULT_MIGRATIONS_DIR, "0044_capability_scopes.sql"), join(shipped, "0044_capability_scopes.sql"));
    const latest = loadMigrations(DEFAULT_MIGRATIONS_DIR).length;
    const result = migrate(db, shipped);
    expect(result).toMatchObject({ from: 43, to: latest, applied: Array.from({ length: latest - 43 }, (_, i) => 44 + i) });
    expect(tableExists(db, "router_capability_policies")).toBe(true);
  });

  it("upgrades v67 workers, backfills kind, allows project-less side chats, enforces CHECK constraints, and installs all Worker indexes", () => {
    db = openDatabase(join(dir, "hub-0068.sqlite"));
    expect(migrate(db, releasedMigrations(67)).to).toBe(67);
    const now = 1_700_000_000_000;
    db.run("INSERT INTO pms (id, name, created_at) VALUES (1, 'pm-one', ?)", now);
    db.run("INSERT INTO conversations (id, kind, pm_id, project_id, title, created_at) VALUES (1, 'pm', 1, NULL, 'pm-one', ?)", now);
    db.run("INSERT INTO projects (id, name, pm_id, conversation_id, created_at, updated_at) VALUES (1, 'proj-one', 1, 1, ?, ?)", now, now);
    db.run("INSERT INTO conversations (id, kind, pm_id, project_id, title, created_at) VALUES (2, 'worker', 1, 1, 'task-w', ?)", now);
    db.run("INSERT INTO conversations (id, kind, pm_id, project_id, title, created_at) VALUES (3, 'worker', 1, 1, 'sc-w', ?)", now);
    db.run("INSERT INTO conversations (id, kind, pm_id, project_id, title, created_at) VALUES (4, 'worker', 1, NULL, 'projectless-sc', ?)", now);
    db.run(
      `INSERT INTO workers (id, project_id, pm_id, pm_conversation_id, worker_conversation_id, title, task, readonly, workspace, status, created_at, updated_at)
       VALUES (1, 1, 1, 1, 2, 'task-w', 'do work', 0, 'main', 'open', ?, ?)`,
      now, now,
    );
    db.run(
      `INSERT INTO workers (id, project_id, pm_id, pm_conversation_id, worker_conversation_id, title, task, readonly, workspace, status, created_at, updated_at)
       VALUES (2, 1, 1, 1, 3, 'sc-w', '', 1, 'main', 'open', ?, ?)`,
      now, now,
    );
    db.run(
      `INSERT INTO agent_sessions (id, role, conversation_id, pm_id, vendor_session_id, cwd, created_at, updated_at)
       VALUES (1, 'pm', 1, 1, 'vs-1', '.', ?, ?)`,
      now, now,
    );
    db.run(
      `INSERT INTO worker_side_chats (worker_id, pm_id, client_id, source_session_id, fork_cut_message_id, created_at)
       VALUES (2, 1, 'cid-1', 1, 0, ?)`,
      now,
    );

    const upgraded = migrate(db, DEFAULT_MIGRATIONS_DIR);
    expect(upgraded.to).toBeGreaterThanOrEqual(68);
    expect(upgraded.applied).toContain(68);
    expect(db.all<{ id: number; kind: string }>("SELECT id, kind FROM workers ORDER BY id")).toEqual([
      { id: 1, kind: "task" },
      { id: 2, kind: "side_chat" },
    ]);

    db.run(
      `INSERT INTO workers (id, project_id, pm_id, pm_conversation_id, worker_conversation_id, title, task, readonly, workspace, status, created_at, updated_at, kind)
       VALUES (3, NULL, 1, 1, 4, 'projectless-sc', '', 1, 'main', 'open', ?, ?, 'side_chat')`,
      now, now,
    );
    expect(db.get<{ project_id: number | null; kind: string }>("SELECT project_id, kind FROM workers WHERE id = 3")).toEqual({
      project_id: null,
      kind: "side_chat",
    });

    db.run("INSERT INTO conversations (id, kind, pm_id, project_id, title, created_at) VALUES (5, 'worker', 1, NULL, 'bad-task', ?)", now);
    expect(() =>
      db!.run(
        `INSERT INTO workers (project_id, pm_id, pm_conversation_id, worker_conversation_id, title, task, readonly, workspace, created_at, updated_at, kind)
         VALUES (NULL, 1, 1, 5, 'bad-task', 'x', 1, 'main', ?, ?, 'task')`,
        now, now,
      ),
    ).toThrow(/CHECK constraint failed/);

    expect(() =>
      db!.run(
        `INSERT INTO workers (project_id, pm_id, pm_conversation_id, worker_conversation_id, title, task, readonly, workspace, created_at, updated_at, kind)
         VALUES (NULL, 1, 1, 5, 'bad-writable-sc', '', 0, 'main', ?, ?, 'side_chat')`,
        now, now,
      ),
    ).toThrow(/CHECK constraint failed/);

    expect(() =>
      db!.run(
        `INSERT INTO workers (project_id, pm_id, pm_conversation_id, worker_conversation_id, title, task, readonly, workspace, branch, worktree_path, created_at, updated_at, kind)
         VALUES (1, 1, 1, 5, 'bad-wt-sc', '', 1, 'worktree', 'b', '/tmp/wt', ?, ?, 'side_chat')`,
        now, now,
      ),
    ).toThrow(/CHECK constraint failed/);

    const indexes = db
      .all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'workers' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .map((r) => r.name);
    expect(indexes).toEqual(["workers_branch", "workers_pm", "workers_pm_open", "workers_project", "workers_worktree_path"]);
    expect(db.get("PRAGMA integrity_check")).toEqual({ integrity_check: "ok" });
    expect(db.all("PRAGMA foreign_key_check")).toEqual([]);
  });

  it("0070 upgrades v69 turn_tools, preserves existing rows with target NULL, and allows storing normalized targets", () => {
    db = openDatabase(join(dir, "hub-0070.sqlite"));
    expect(migrate(db, releasedMigrations(69)).to).toBe(69);
    const now = 1_700_000_000_000;
    db.run("INSERT INTO pms (id, name, created_at) VALUES (1, 'pm-one', ?)", now);
    db.run("INSERT INTO conversations (id, kind, pm_id, project_id, title, created_at) VALUES (1, 'pm', 1, NULL, 'pm-one', ?)", now);
    db.run(
      `INSERT INTO agent_sessions (id, role, conversation_id, pm_id, vendor_session_id, cwd, created_at, updated_at)
       VALUES (1, 'pm', 1, 1, 'vs-1', '.', ?, ?)`,
      now, now,
    );
    db.run(
      `INSERT INTO turns (id, conversation_id, session_id, cause, status, outcome, started_at, ended_at, duration_ms, updated_at)
       VALUES (1, 1, 1, 'input', 'ended', 'ok', ?, ?, 0, ?)`,
      now, now, now,
    );
    db.run(
      `INSERT INTO turn_tools (turn_id, tool_use_id, name, summary, status, recorded_at)
       VALUES (1, 't-legacy', 'Read', 'Reading a.ts', 'done', ?)`,
      now,
    );

    const upgraded = migrate(db, DEFAULT_MIGRATIONS_DIR);
    expect(upgraded.to).toBeGreaterThanOrEqual(70);
    expect(upgraded.applied).toContain(70);

    const cols = db.all<{ name: string }>("PRAGMA table_info(turn_tools)").map((c) => c.name);
    expect(cols).toContain("target");
    expect(
      db.get<{ tool_use_id: string; target: string | null }>("SELECT tool_use_id, target FROM turn_tools WHERE tool_use_id = 't-legacy'"),
    ).toEqual({ tool_use_id: "t-legacy", target: null });

    db.run(
      `INSERT INTO turn_tools (turn_id, tool_use_id, name, summary, target, status, recorded_at)
       VALUES (1, 't-new', 'Read', 'Reading b.ts', 'src/b.ts', 'done', ?)`,
      now,
    );
    expect(
      db.get<{ target: string | null }>("SELECT target FROM turn_tools WHERE tool_use_id = 't-new'"),
    ).toEqual({ target: "src/b.ts" });

    const expectedIndexes = ["idx_turn_tools_open", "idx_turn_tools_tool_use"];
    const indexesOfTurnTools = () =>
      db!
        .all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'turn_tools' AND name NOT LIKE 'sqlite_%' ORDER BY name")
        .map((r) => r.name);
    expect(indexesOfTurnTools()).toEqual(expectedIndexes);

    // Rerunning 0070 after a user_version rollback must succeed idempotently and preserve existing targets and indexes.
    db.exec("PRAGMA user_version = 69");
    const rerun = migrate(db, DEFAULT_MIGRATIONS_DIR);
    expect(rerun.to).toBe(upgraded.to);
    expect(rerun.applied).toContain(70);
    expect(
      db.all<{ tool_use_id: string; target: string | null }>("SELECT tool_use_id, target FROM turn_tools ORDER BY rowid"),
    ).toEqual([
      { tool_use_id: "t-legacy", target: null },
      { tool_use_id: "t-new", target: "src/b.ts" },
    ]);
    expect(indexesOfTurnTools()).toEqual(expectedIndexes);
    expect(db.get("PRAGMA integrity_check")).toEqual({ integrity_check: "ok" });
    expect(db.all("PRAGMA foreign_key_check")).toEqual([]);
  });

  it("0071 creates feishu_app_tombstone with single-row and boolean checks and stays idempotent on rollback rerun", () => {
    db = openDatabase(join(dir, "hub-0071.sqlite"));
    expect(migrate(db, releasedMigrations(70)).to).toBe(70);
    expect(tableExists(db, "feishu_app_tombstone")).toBe(false);

    const upgraded = migrate(db, DEFAULT_MIGRATIONS_DIR);
    expect(upgraded.to).toBeGreaterThanOrEqual(71);
    expect(upgraded.applied).toContain(71);
    expect(tableExists(db, "feishu_app_tombstone")).toBe(true);

    db.run("INSERT INTO feishu_app_tombstone (id, disconnected_at, dissolve_chats) VALUES (1, 1700000000000, 1)");
    expect(() =>
      db!.run("INSERT INTO feishu_app_tombstone (id, disconnected_at, dissolve_chats) VALUES (2, 1700000000001, 0)"),
    ).toThrow(/CHECK constraint failed/);
    expect(() =>
      db!.run("UPDATE feishu_app_tombstone SET dissolve_chats = 2 WHERE id = 1"),
    ).toThrow(/CHECK constraint failed/);

    db.exec("PRAGMA user_version = 70");
    const rerun = migrate(db, DEFAULT_MIGRATIONS_DIR);
    expect(rerun.to).toBe(upgraded.to);
    expect(rerun.applied).toContain(71);
    expect(
      db.all<{ id: number; disconnected_at: number; dissolve_chats: number }>("SELECT id, disconnected_at, dissolve_chats FROM feishu_app_tombstone"),
    ).toEqual([{ id: 1, disconnected_at: 1_700_000_000_000, dissolve_chats: 1 }]);
    expect(db.get("PRAGMA integrity_check")).toEqual({ integrity_check: "ok" });
    expect(db.all("PRAGMA foreign_key_check")).toEqual([]);
  });

  it("the latest migration is idempotent when re-executed after a user_version rollback", () => {
    db = openDatabase(join(dir, "hub-latest-idempotent.sqlite"));
    const latest = migrate(db, DEFAULT_MIGRATIONS_DIR).to;
    expect(latest).toBeGreaterThanOrEqual(70);
    db.exec(`PRAGMA user_version = ${latest - 1}`);
    const rerun = migrate(db, DEFAULT_MIGRATIONS_DIR);
    expect(rerun.to).toBe(latest);
    expect(rerun.applied).toEqual([latest]);
    expect(db.get("PRAGMA integrity_check")).toEqual({ integrity_check: "ok" });
    expect(db.all("PRAGMA foreign_key_check")).toEqual([]);
  });

  const tamperings: { name: string; tamper: (migrations: string) => void; error: RegExp }[] = [
    {
      name: "a file the manifest does not list",
      tamper: (m) => writeFileSync(join(m, "0003_c.sql"), "CREATE TABLE c (x INTEGER);"),
      error: new RegExp(`0003_c\\.sql is not listed in manifest\\.sha256 \\(append "${migrationChecksum(Buffer.from("CREATE TABLE c (x INTEGER);"))}  0003_c\\.sql"\\)`),
    },
    {
      name: "a migration edited after it was listed",
      tamper: (m) => appendFileSync(join(m, "0002_b.sql"), "\nCREATE TABLE extra (x INTEGER);"),
      error: /0002_b\.sql has sha256 [0-9a-f]{64}, but manifest\.sha256 expects [0-9a-f]{64}/,
    },
    {
      name: "two migrations claiming one version",
      tamper: (m) => writeMigration(m, "0002_other.sql", "SELECT 1;"),
      error: /lists 0002_other\.sql where version 3 belongs/,
    },
    {
      name: "a gap in the numbering",
      tamper: (m) => {
        rmSync(join(m, "0002_b.sql"));
        writeMigration(m, "0003_c.sql", "SELECT 1;");
      },
      error: /lists 0003_c\.sql where version 2 belongs/,
    },
    {
      name: "a missing manifest",
      tamper: (m) => unlinkSync(join(m, MIGRATION_MANIFEST)),
      error: /manifest\.sha256 is missing/,
    },
    {
      name: "a malformed manifest line",
      tamper: (m) => appendFileSync(join(m, MIGRATION_MANIFEST), "not a checksum line\n"),
      error: /manifest\.sha256 line 3 is not/,
    },
  ];

  it.each(tamperings)("refuses $name and applies nothing", ({ tamper, error }) => {
    const migrations = join(dir, "migrations");
    writeMigration(migrations, "0001_a.sql", "CREATE TABLE a (x INTEGER);");
    writeMigration(migrations, "0002_b.sql", "CREATE TABLE b (x INTEGER);");
    tamper(migrations);
    db = openDatabase(":memory:");
    expect(() => migrate(db!, migrations)).toThrow(error);
    expect(userVersion(db)).toBe(0);
    expect(tableExists(db, "a")).toBe(false);
  });
});

describe("pre-upgrade backup preservation across repeated migration failures", () => {
  it("preserves the pre-upgrade rollback backup across three consecutive restarts after a partial migration commit and prunes only after recovery", () => {
    const dbFile = join(dir, "hub.sqlite");
    const migV1 = join(dir, "mig-v1");
    writeMigration(migV1, "0001_init.sql", "CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL);");
    db = openDatabase(dbFile);
    migrate(db, migV1);
    db.run("INSERT INTO items (name) VALUES ('before-upgrade')");

    const migBroken = join(dir, "mig-broken");
    writeMigration(migBroken, "0001_init.sql", "CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL);");
    writeMigration(migBroken, "0002_step1.sql", "CREATE TABLE step1 (id INTEGER PRIMARY KEY);");
    writeMigration(migBroken, "0003_step2.sql", "CREATE TABLE items (dup INTEGER);");

    let clock = Date.UTC(2026, 10, 28, 8, 0, 0);
    const tick = () => (clock += 60_000);

    // Attempt 1 backs up v1, commits 0002 (user_version = 2), and fails on 0003.
    expect(() => migrate(db!, migBroken, { now: tick })).toThrow(/0003_step2\.sql/);
    expect(userVersion(db)).toBe(2);

    // Three consecutive restarts while 0003 keeps failing must keep the v1 rollback backup and create zero intermediate v2 backups.
    for (let attempt = 0; attempt < 3; attempt++) {
      db.close();
      const reopened = openDatabase(dbFile);
      db = reopened;
      expect(() => migrate(reopened, migBroken, { now: tick })).toThrow(/0003_step2\.sql/);
      expect(userVersion(reopened)).toBe(2);
      const backups = readdirSync(dir).filter((name) => name.startsWith("hub.sqlite.bak-"));
      expect(backups).toHaveLength(1);
      expect(backups[0]).toMatch(/^hub\.sqlite\.bak-1-/);
    }

    const rollbackBackup = readdirSync(dir).find((name) => name.startsWith("hub.sqlite.bak-1-"))!;
    const openedBackup = openDatabase(join(dir, rollbackBackup));
    try {
      expect(userVersion(openedBackup)).toBe(1);
      expect(openedBackup.all<{ name: string }>("SELECT name FROM items")).toEqual([{ name: "before-upgrade" }]);
    } finally {
      openedBackup.close();
    }

    // Once 0003 is fixed, migration finishes and preserves the v1 rollback backup.
    writeMigration(migBroken, "0003_step2.sql", "CREATE TABLE step2 (id INTEGER PRIMARY KEY);");
    db.close();
    db = openDatabase(dbFile);
    const recovered = migrate(db, migBroken, { now: tick });
    expect(recovered.to).toBe(3);
    expect(recovered.backupFile).toBe(join(dir, rollbackBackup));
    expect(readdirSync(dir).filter((name) => name.startsWith("hub.sqlite.bak-"))).toEqual([rollbackBackup]);
  });

  it("keeps the original rollback backup across multi-step partial progress and keeps disk bounded on first-migration crash loops", () => {
    const dbFile = join(dir, "hub.sqlite");
    const migV1 = join(dir, "mig-v1");
    writeMigration(migV1, "0001_init.sql", "CREATE TABLE t1 (id INTEGER PRIMARY KEY);");
    db = openDatabase(dbFile);
    migrate(db, migV1);

    // First upgrade v1 -> v2 succeeds to seed an older bak-1 backup.
    const migV2 = join(dir, "mig-v2");
    writeMigration(migV2, "0001_init.sql", "CREATE TABLE t1 (id INTEGER PRIMARY KEY);");
    writeMigration(migV2, "0002_v2.sql", "CREATE TABLE t2 (id INTEGER PRIMARY KEY);");
    let clock = Date.UTC(2026, 10, 28, 9, 0, 0);
    const tick = () => (clock += 60_000);
    migrate(db, migV2, { now: tick });

    // Crash loop failing on the very first pending migration (0003) keeps bak-1 intact and caps bak-2 to one file.
    const migFailFirst = join(dir, "mig-fail-first");
    writeMigration(migFailFirst, "0001_init.sql", "CREATE TABLE t1 (id INTEGER PRIMARY KEY);");
    writeMigration(migFailFirst, "0002_v2.sql", "CREATE TABLE t2 (id INTEGER PRIMARY KEY);");
    writeMigration(migFailFirst, "0003_v3.sql", "CREATE TABLE t1 (dup INTEGER);");
    for (let i = 0; i < 3; i++) {
      expect(() => migrate(db!, migFailFirst, { now: tick })).toThrow(/0003_v3\.sql/);
    }
    const afterLoop = readdirSync(dir).filter((name) => name.startsWith("hub.sqlite.bak-")).sort();
    expect(afterLoop.filter((n) => n.startsWith("hub.sqlite.bak-1-"))).toHaveLength(1);
    expect(afterLoop.filter((n) => n.startsWith("hub.sqlite.bak-2-"))).toHaveLength(1);

    // Multi-step partial progress: 0003 commits while 0004 fails, then 0004 commits while 0005 fails, then 0005 succeeds.
    writeMigration(migFailFirst, "0003_v3.sql", "CREATE TABLE t3 (id INTEGER PRIMARY KEY);");
    writeMigration(migFailFirst, "0004_v4.sql", "CREATE TABLE t1 (dup INTEGER);");
    writeMigration(migFailFirst, "0005_v5.sql", "CREATE TABLE t1 (dup INTEGER);");
    expect(() => migrate(db!, migFailFirst, { now: tick })).toThrow(/0004_v4\.sql/);
    expect(userVersion(db)).toBe(3);

    writeMigration(migFailFirst, "0004_v4.sql", "CREATE TABLE t4 (id INTEGER PRIMARY KEY);");
    expect(() => migrate(db!, migFailFirst, { now: tick })).toThrow(/0005_v5\.sql/);
    expect(userVersion(db)).toBe(4);

    writeMigration(migFailFirst, "0005_v5.sql", "CREATE TABLE t5 (id INTEGER PRIMARY KEY);");
    expect(migrate(db!, migFailFirst, { now: tick }).to).toBe(5);
    const finalBackups = readdirSync(dir).filter((name) => name.startsWith("hub.sqlite.bak-")).sort();
    expect(finalBackups.some((n) => n.startsWith("hub.sqlite.bak-2-"))).toBe(true);
    expect(finalBackups.some((n) => n.startsWith("hub.sqlite.bak-3-") || n.startsWith("hub.sqlite.bak-4-"))).toBe(false);
  });

  it("preserves the pre-upgrade rollback backup across subprocess crashes immediately after SQLite COMMIT before anchor advance", () => {
    const dbFile = join(dir, "hub.sqlite");
    const migV1 = join(dir, "mig-v1");
    writeMigration(migV1, "0001_init.sql", "CREATE TABLE seed (name TEXT NOT NULL);");
    db = openDatabase(dbFile);
    migrate(db, migV1);
    db.run("INSERT INTO seed (name) VALUES ('pre-upgrade-data')");
    db.close();
    db = undefined;

    const migV4 = join(dir, "mig-v4");
    writeMigration(migV4, "0001_init.sql", "CREATE TABLE seed (name TEXT NOT NULL);");
    writeMigration(migV4, "0002_step2.sql", "CREATE TABLE step2 (id INTEGER PRIMARY KEY);");
    writeMigration(migV4, "0003_step3.sql", "CREATE TABLE step3 (id INTEGER PRIMARY KEY);");
    writeMigration(migV4, "0004_step4.sql", "CREATE TABLE step4 (id INTEGER PRIMARY KEY);");

    const dbModuleUrl = new URL("./db.ts", import.meta.url).href;
    const migrateModuleUrl = new URL("./migrate.ts", import.meta.url).href;
    const crashScript = [
      `const { openDatabase } = await import(${JSON.stringify(dbModuleUrl)});`,
      `const { migrate } = await import(${JSON.stringify(migrateModuleUrl)});`,
      `const [dbPath, migrationsDir, tick] = process.argv.slice(1);`,
      `const d = openDatabase(dbPath);`,
      `const origTx = d.transaction.bind(d);`,
      `d.transaction = (fn) => { const out = origTx(fn); process.exit(77); return out; };`,
      `migrate(d, migrationsDir, { now: () => Number(tick) });`,
      `process.exit(78);`,
    ].join("\n");

    let clock = Date.UTC(2026, 10, 28, 10, 0, 0);
    const tick = () => (clock += 60_000);

    // Two consecutive crashes right after COMMIT (v1->v2, then v2->v3) before post-commit anchor write.
    for (const expectedVersion of [2, 3]) {
      const child = spawnSync(process.execPath, ["--input-type=module", "-e", crashScript, dbFile, migV4, String(tick())], {
        encoding: "utf8",
      });
      expect(child.status, child.stderr).toBe(77);
      const checkDb = openDatabase(dbFile);
      try {
        expect(userVersion(checkDb)).toBe(expectedVersion);
      } finally {
        checkDb.close();
      }
      const backups = readdirSync(dir).filter((name) => name.startsWith("hub.sqlite.bak-"));
      expect(backups).toHaveLength(1);
      expect(backups[0]).toMatch(/^hub\.sqlite\.bak-1-/);
    }

    // Final recovery completes v3->v4 while preserving the v1 rollback backup with original pre-upgrade data.
    db = openDatabase(dbFile);
    const result = migrate(db, migV4, { now: tick });
    expect(result.to).toBe(4);
    const finalBackups = readdirSync(dir).filter((name) => name.startsWith("hub.sqlite.bak-"));
    expect(finalBackups).toHaveLength(1);
    expect(finalBackups[0]).toMatch(/^hub\.sqlite\.bak-1-/);

    const rollback = openDatabase(join(dir, finalBackups[0]!));
    try {
      expect(userVersion(rollback)).toBe(1);
      expect(rollback.all<{ name: string }>("SELECT name FROM seed")).toEqual([{ name: "pre-upgrade-data" }]);
    } finally {
      rollback.close();
    }
  });

  it("creates a fresh backup capturing post-restore writes after a manual rollback from a failed migration", () => {
    const dbFile = join(dir, "hub.sqlite");
    const migV1 = join(dir, "mig-v1-restore");
    writeMigration(migV1, "0001_init.sql", "CREATE TABLE items (name TEXT NOT NULL);");
    db = openDatabase(dbFile);
    migrate(db, migV1);
    db.run("INSERT INTO items (name) VALUES ('original')");

    const migBroken = join(dir, "mig-broken-restore");
    writeMigration(migBroken, "0001_init.sql", "CREATE TABLE items (name TEXT NOT NULL);");
    writeMigration(migBroken, "0002_step2.sql", "CREATE TABLE step2 (id INTEGER PRIMARY KEY);");
    writeMigration(migBroken, "0003_fail.sql", "CREATE TABLE items (dup INTEGER);");

    let clock = Date.UTC(2026, 10, 28, 11, 0, 0);
    const tick = () => (clock += 60_000);
    expect(() => migrate(db!, migBroken, { now: tick })).toThrow(/0003_fail\.sql/);
    expect(userVersion(db)).toBe(2);
    const originalBackup = readdirSync(dir).find((name) => name.startsWith("hub.sqlite.bak-1-"))!;
    db.close();
    db = undefined;

    // Manually restore v1 backup over hub.sqlite (and clear WAL sidecars), then write new v1 data.
    for (const suffix of ["", "-wal", "-shm"]) rmSync(`${dbFile}${suffix}`, { force: true });
    copyFileSync(join(dir, originalBackup), dbFile);
    db = openDatabase(dbFile);
    expect(userVersion(db)).toBe(1);
    db.run("INSERT INTO items (name) VALUES ('post-restore-write')");

    // Retry upgrade against fixed migrations: must take a fresh backup that includes post-restore writes.
    writeMigration(migBroken, "0003_fail.sql", "CREATE TABLE step3 (id INTEGER PRIMARY KEY);");
    const recovered = migrate(db, migBroken, { now: tick });
    expect(recovered.to).toBe(3);
    expect(recovered.backupFile).toBeDefined();
    expect(recovered.backupFile).not.toBe(join(dir, originalBackup));

    const freshBackup = openDatabase(recovered.backupFile!);
    try {
      expect(userVersion(freshBackup)).toBe(1);
      expect(freshBackup.all<{ name: string }>("SELECT name FROM items ORDER BY rowid")).toEqual([
        { name: "original" },
        { name: "post-restore-write" },
      ]);
    } finally {
      freshBackup.close();
    }
  });

  it("bounds same-version backups and preserves older rollback backups across 5 subprocess crashes right after VACUUM INTO before anchor write", () => {
    const dbFile = join(dir, "hub.sqlite");
    const migV1 = join(dir, "mig-v1-pre-anchor");
    writeMigration(migV1, "0001_init.sql", "CREATE TABLE seed (name TEXT NOT NULL);");
    db = openDatabase(dbFile);
    migrate(db, migV1);
    db.run("INSERT INTO seed (name) VALUES ('pre-upgrade-data')");
    db.close();
    db = undefined;

    // Seed an older rollback backup that must never be evicted across crash-looping restarts.
    writeFileSync(join(dir, "hub.sqlite.bak-0-20251128T000000Z"), "v0-rollback");

    const migV4 = join(dir, "mig-v4-pre-anchor");
    writeMigration(migV4, "0001_init.sql", "CREATE TABLE seed (name TEXT NOT NULL);");
    writeMigration(migV4, "0002_step2.sql", "CREATE TABLE step2 (id INTEGER PRIMARY KEY);");
    writeMigration(migV4, "0003_step3.sql", "CREATE TABLE step3 (id INTEGER PRIMARY KEY);");
    writeMigration(migV4, "0004_step4.sql", "CREATE TABLE step4 (id INTEGER PRIMARY KEY);");

    const dbModuleUrl = new URL("./db.ts", import.meta.url).href;
    const migrateModuleUrl = new URL("./migrate.ts", import.meta.url).href;
    const crashScript = [
      `const { openDatabase } = await import(${JSON.stringify(dbModuleUrl)});`,
      `const { migrate } = await import(${JSON.stringify(migrateModuleUrl)});`,
      `const [dbPath, migrationsDir, tick] = process.argv.slice(1);`,
      `const d = openDatabase(dbPath);`,
      `const origRun = d.run.bind(d);`,
      `d.run = (sql, ...params) => { const out = origRun(sql, ...params); if (sql === "VACUUM INTO ?") process.exit(77); return out; };`,
      `migrate(d, migrationsDir, { now: () => Number(tick) });`,
      `process.exit(78);`,
    ].join("\n");

    let clock = Date.UTC(2026, 10, 28, 12, 0, 0);
    const tick = () => (clock += 60_000);

    for (let attempt = 0; attempt < 5; attempt++) {
      const child = spawnSync(process.execPath, ["--input-type=module", "-e", crashScript, dbFile, migV4, String(tick())], {
        encoding: "utf8",
      });
      expect(child.status, child.stderr).toBe(77);
      const checkDb = openDatabase(dbFile);
      try {
        expect(userVersion(checkDb)).toBe(1);
      } finally {
        checkDb.close();
      }
      expect(readMigrationAnchor(dbFile)).toBeNull();
      const entries = readdirSync(dir);
      const backups = entries.filter((name) => name.startsWith("hub.sqlite.bak-")).sort();
      const staging = entries.filter((name) => name.startsWith("hub.sqlite.backup"));
      expect(backups.filter((n) => n.startsWith("hub.sqlite.bak-0-"))).toHaveLength(1);
      expect(backups.filter((n) => n.startsWith("hub.sqlite.bak-1-")).length).toBeLessThanOrEqual(1);
      expect(backups.length).toBeLessThanOrEqual(MAX_DB_BACKUPS + 1);
      expect(staging.length).toBeLessThanOrEqual(1);
    }

    // Recovery finishes cleanly, removes any staging file, and preserves the v1 rollback backup.
    db = openDatabase(dbFile);
    const result = migrate(db, migV4, { now: tick });
    expect(result.to).toBe(4);
    const finalEntries = readdirSync(dir);
    expect(finalEntries.filter((name) => name.startsWith("hub.sqlite.backup"))).toEqual([]);
    const finalBackups = finalEntries.filter((name) => name.startsWith("hub.sqlite.bak-")).sort();
    expect(finalBackups.length).toBeLessThanOrEqual(MAX_DB_BACKUPS);
    const v1Bak = finalBackups.find((n) => n.startsWith("hub.sqlite.bak-1-"));
    expect(v1Bak).toBeDefined();
    const rollback = openDatabase(join(dir, v1Bak!));
    try {
      expect(userVersion(rollback)).toBe(1);
      expect(rollback.all<{ name: string }>("SELECT name FROM seed")).toEqual([{ name: "pre-upgrade-data" }]);
    } finally {
      rollback.close();
    }
  });
});

it.each([78, 79])("checks sealed Worker cleanup on v%i and again after upgrading the same connection", version => {
  db = openDatabase(join(dir, "cleanup.sqlite"));
  const store = db;
  expect(migrate(store, releasedMigrations(version)).to).toBe(version);
  const evidence = createExitEvidence(store);
  const e = evidence.enroll(() => insertMigrationWorker(store));
  const blocked = () => blocksWorkerCleanup(store, e.workerId);
  expect(blocked()).toBe(true);
  const drain = evidence.drain(e)!;
  expect(blocked()).toBe(true);
  expect(evidence.seal(drain, () => true)).toBe(true);
  expect(blocksWorkerCleanup(store, e.workerId, e.sessionId + 1)).toBe(true);
  expect(blocked()).toBe(false);

  for (const claimedVersion of [0, 80]) {
    expect(() => store.transaction(() => {
      store.exec(`PRAGMA user_version=${claimedVersion}`);
      blocked();
    })).toThrow(/no such table: worker_resource_holds/);
    expect(blocked()).toBe(false);
  }

  expect(migrate(store, releasedMigrations(80)).to).toBe(80);
  store.run("INSERT INTO worker_resource_requests(worker_id,slot) VALUES(?,'lab')", e.workerId);
  store.run("INSERT INTO worker_resource_holds(slot,worker_id,execution_id) VALUES('lab',?,?)", e.workerId, e.executionId);
  expect(blocked()).toBe(true);
  store.run("DELETE FROM worker_resource_holds WHERE worker_id=?", e.workerId);
  expect(blocked()).toBe(false);
  store.exec("DROP TABLE worker_resource_holds");
  expect(blocked).toThrow(/no such table: worker_resource_holds/);
  store.run("DELETE FROM worker_launch_guards WHERE worker_id=?", e.workerId);
  expect(blocked()).toBe(true);
});

it("backs up the v79 queue and pending launch without inferring any resource ownership", () => {
  db = openDatabase(join(dir, "v79.sqlite"));
  expect(migrate(db, releasedMigrations(79)).to).toBe(79);
  insertMigrationWorker(db);
  db.exec(`
    INSERT INTO messages(conversation_id,session_id,worker_id,sender,kind,text,dedupe_key,status,created_at,updated_at)
      VALUES(2,1,1,'pm','text','Old input','key','queued',1,1);
    INSERT INTO actions(type,dedupe_key,params,next_attempt_at,created_at,updated_at)
      VALUES('session.send','key','{"sessionId":1,"messageId":1,"source":"user"}',1,1,1);
    INSERT INTO task_group_requests(pm_id,request_id,digest,worker_id) VALUES(1,'old','digest',1);
    INSERT INTO worker_executions(worker_id,session_id,generation,execution_id,owner,phase,fence,registered)
      VALUES(1,1,1,'execution','owner','draining','fence',1);
    INSERT INTO worker_launch_guards(worker_id) VALUES(1);
    INSERT INTO worker_pending_launches(launch_id,execution_id) VALUES('launch','execution');
    INSERT INTO task_graphs(id,project_id,pm_id,conversation_id,title,status,created_at,updated_at)
      VALUES(1,1,1,1,'Graph','active',1,1);
    INSERT INTO task_graph_steps(id,graph_id,node_key,title,status,worker_ids_json,created_at,updated_at)
      VALUES(1,1,'a','Step','pending','[1]',1,1);
    INSERT INTO task_graph_step_slots(step_id,slot,queued_at) VALUES(1,'lab',37);
  `);
  const snapshot = (d: Db) => ["workers", "agent_sessions", "messages", "actions", "task_group_requests", "worker_executions",
    "worker_launch_guards", "worker_pending_launches", "task_graphs", "task_graph_steps", "task_graph_step_slots"]
    .map(table => d.all(`SELECT * FROM ${table}`));
  const before = snapshot(db);
  const result = migrate(db, releasedMigrations(80));
  expect(result.applied).toEqual([80]);
  const backup = openDatabase(result.backupFile!);
  try {
    expect(userVersion(backup)).toBe(79);
    expect(tableExists(backup, "worker_resource_holds")).toBe(false);
    expect(snapshot(backup)).toEqual(before);
  } finally { backup.close(); }
  expect(snapshot(db)).toEqual(before);
  expect(db.all("SELECT * FROM worker_resource_holds")).toEqual([]);
  expect(db.all("SELECT * FROM worker_resource_requests")).toEqual([]);
  expect(db.all("PRAGMA foreign_key_check")).toEqual([]);
});

it.each([86, 87, 88])("preserves reports and triggers without inferring references or creation receipts from v%i", (from) => {
  const path = join(dir, "reports.sqlite");
  const source = releasedMigrations(from);
  const target = from === 88 ? source : releasedMigrations(88);
  db = openDatabase(path);
  expect(migrate(db, source).to).toBe(from);
  db.exec(`
    INSERT INTO pms(id,name,created_at) VALUES(1,'PM',0),(2,'Other',0);
    INSERT INTO conversations(id,kind,pm_id,title,created_at) VALUES(1,'pm',1,'PM',1);
    INSERT INTO projects(id,name,pm_id,conversation_id,created_at,updated_at) VALUES(1,'A',1,1,1,1);
    INSERT INTO router_items(id,pm_id,project_id,conversation_id,kind,status,summary,links_json,created_at,updated_at)
      VALUES (1,1,1,1,'report','unread','[[G12]]','[{"label":"Piece #19","target":"worker:19"}]',2,2);
    INSERT INTO triggers(id,pm_id,name,command,body,created_at,updated_at) VALUES(1,2,'Clock','clock','Reminder',2,2);
  `);
  if (from >= 87) db.run("INSERT INTO router_report_references(item_id,reference_version,pm_created_at) VALUES(1,1,0)");
  if (from >= 88) db.run("INSERT INTO trigger_create_requests(pm_id,client_id,digest,trigger_id) VALUES(2,'client','digest',1)");
  const reports = db.all("SELECT * FROM router_items");
  const triggers = db.all("SELECT * FROM triggers");
  expect(migrate(db, target).applied).toEqual([87, 88].filter(version => version > from));
  db.close();

  db = openDatabase(path);
  expect(migrate(db, target).applied).toEqual([]);
  expect(db.all("SELECT * FROM router_items")).toEqual(reports);
  expect(db.all("SELECT * FROM triggers")).toEqual(triggers);
  expect(db.all("SELECT * FROM router_report_references")).toEqual(from >= 87
    ? [{ item_id: 1, reference_version: 1, pm_created_at: 0 }] : []);
  const receipts = from >= 88 ? [{ pm_id: 2, client_id: "client", digest: "digest", trigger_id: 1, removed_at: null }] : [];
  expect(db.all("SELECT * FROM trigger_create_requests")).toEqual(receipts);
  expect(db.get("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'trigger_create_removed'")).toBeDefined();
  expect(db.get("PRAGMA integrity_check")).toEqual({ integrity_check: "ok" });
  expect(db.all("PRAGMA foreign_key_check")).toEqual([]);

  db.run("DELETE FROM router_items WHERE id = 1");
  expect(db.all("SELECT * FROM router_report_references")).toEqual([]);
  expect(db.all("SELECT * FROM trigger_create_requests")).toEqual(receipts);
  db.run("DELETE FROM pms WHERE id = 2");
  expect(db.all("SELECT * FROM trigger_create_requests")).toEqual([]);
});

it.each([86, 87, 88])("upgrades live and historical groups from v%i through v89 without rewriting other records", from => {
  db = openDatabase(join(dir, "groups.sqlite"));
  expect(migrate(db, releasedMigrations(from)).to).toBe(from);
  insertMigrationWorker(db);
  db.exec(`
    INSERT INTO task_groups(id,pm_id,name) VALUES(1,1,'Live'),(2,1,'Past');
    INSERT INTO task_group_events(group_id,kind,at,worker_id,name) VALUES(1,'joined',1,1,'Live');
    INSERT INTO router_items(id,pm_id,project_id,conversation_id,kind,status,summary,links_json,created_at,updated_at)
      VALUES(1,1,1,1,'report','unread','G1','[]',1,1);
    INSERT INTO triggers(id,pm_id,name,command,body,created_at,updated_at) VALUES(1,1,'Clock','clock','Reminder',1,1);
  `);
  if (from >= 87) db.run("INSERT INTO router_report_references(item_id,reference_version,pm_created_at) VALUES(1,1,1)");
  if (from >= 88) db.run("INSERT INTO trigger_create_requests(pm_id,client_id,digest,trigger_id) VALUES(1,'c','digest',1)");
  const stable = (store: Db) => ["workers", "task_groups", "task_group_events", "router_items", "triggers"]
    .map(table => store.all(`SELECT * FROM ${table} ORDER BY rowid`));
  const before = stable(db);
  expect(migrate(db, releasedMigrations(89)).applied).toEqual([87, 88, 89].filter(v => v > from));
  expect(stable(db)).toEqual(before);
  expect(db.all("SELECT id,status FROM task_group_status ORDER BY id")).toEqual([{ id: 1, status: "open" }, { id: 2, status: "closed" }]);
  expect(db.all("SELECT * FROM router_report_references")).toEqual(from >= 87 ? [{ item_id: 1, reference_version: 1, pm_created_at: 1 }] : []);
  expect(db.all("SELECT * FROM trigger_create_requests")).toEqual(from >= 88
    ? [{ pm_id: 1, client_id: "c", digest: "digest", trigger_id: 1, removed_at: null }] : []);
  expect(db.all("PRAGMA foreign_key_check")).toEqual([]);
  expect(db.get("PRAGMA integrity_check")).toEqual({ integrity_check: "ok" });
});

it("upgrades existing triggers as batched and removes an immediate preference with its owner", () => {
  db = openDatabase(join(dir, "delivery.sqlite"));
  const previous = releasedMigrations(89);
  migrate(db, previous);
  db.exec(`
    INSERT INTO pms(id,name,created_at) VALUES(1,'Test',1);
    INSERT INTO triggers(id,pm_id,name,command,body,created_at,updated_at) VALUES(1,1,'Clock','clock','Reminder',1,1);
  `);
  const original = db.all("SELECT * FROM triggers");
  migrate(db);
  expect(db.all("SELECT * FROM trigger_now")).toEqual([]);
  db.run("INSERT INTO trigger_now VALUES(1)");
  expect(() => migrate(db!, previous)).toThrow(/newer/);
  expect(migrate(db).applied).toEqual([]);
  expect(db.all("SELECT * FROM triggers")).toEqual(original);
  db.run("DELETE FROM triggers WHERE id=1");
  expect(db.all("SELECT * FROM trigger_now")).toEqual([]);
  expect(db.all("PRAGMA foreign_key_check")).toEqual([]);
});
