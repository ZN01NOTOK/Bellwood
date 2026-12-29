import { copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { openDatabase } from "../src/daemon/store/db.ts";
import type { Db } from "../src/daemon/store/db.ts";
import { createSessionStore } from "../src/daemon/store/session-store.ts";
import { migrate, userVersion } from "../src/daemon/store/migrate.ts";
import { writeMigration, writeMigrationManifest } from "../src/daemon/store/test-helpers.ts";
import { createLedger } from "../src/daemon/ledger/index.ts";
import { ConversationNotFoundError, LedgerRequestError } from "../src/shared/ledger.ts";
import { ACTIVE_HANDOVER_STATUSES, HANDOVER_STATUSES } from "../src/shared/handover.ts";
import { taskNodeStateFromLegacy } from "../src/shared/domain.ts";

const migration = fileURLToPath(new URL("../migrations/0001_init.sql", import.meta.url));

let dir: string | undefined;
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

function sqlite(db: string, sql: string): string {
  const trimmed = sql.trim();
  const conn = new DatabaseSync(db, { enableForeignKeyConstraints: false });
  try {
    if (trimmed.startsWith(".read ")) {
      const targetFile = trimmed.slice(6).trim();
      conn.exec(readFileSync(targetFile, "utf8"));
      return "";
    }
    if (/^SELECT\b/i.test(trimmed)) {
      const stmt = conn.prepare(trimmed);
      const rows = stmt.all();
      return rows
        .map((r) => Object.values(r).map((v) => (v === null || v === undefined ? "" : String(v))).join("|"))
        .join("\n");
    }
    conn.exec(sql);
    return "";
  } finally {
    conn.close();
  }
}

function freshDb(): string {
  dir = mkdtempSync(join(tmpdir(), "agent-hub-sql-"));
  return join(dir, "hub.sqlite");
}

describe("0001_init.sql", () => {
  it("在空库上能执行，建出六张表", () => {
    const db = freshDb();
    sqlite(db, `.read ${migration}`);
    const tables = sqlite(db, "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .trim()
      .split("\n");
    expect(tables).toEqual(["actions", "agent_sessions", "conversations", "health", "messages", "pms"]);
  });

  it("消息的去重编号唯一", () => {
    const db = freshDb();
    sqlite(db, `.read ${migration}`);
    sqlite(
      db,
      `INSERT INTO pms (id, name, created_at) VALUES (1, 'pm', 0);
       INSERT INTO conversations (id, kind, pm_id, title, created_at) VALUES (1, 'pm', 1, 'pm', 0);
       INSERT INTO messages (conversation_id, sender, kind, text, dedupe_key, created_at, updated_at)
         VALUES (1, 'user', 'text', 'hi', 'client:a', 0, 0);`,
    );
    expect(() =>
      sqlite(
        db,
        `INSERT INTO messages (conversation_id, sender, kind, text, dedupe_key, created_at, updated_at)
           VALUES (1, 'user', 'text', 'hi again', 'client:a', 0, 0)`,
      ),
    ).toThrow(/UNIQUE/);
  });

  it("动作按（类型，去重键）只有一行", () => {
    const db = freshDb();
    sqlite(db, `.read ${migration}`);
    sqlite(db, `INSERT INTO actions (type, dedupe_key, params, next_attempt_at, created_at, updated_at) VALUES ('session.send', '1', '{}', 0, 0, 0)`);
    expect(() =>
      sqlite(
        db,
        `INSERT INTO actions (type, dedupe_key, params, next_attempt_at, created_at, updated_at) VALUES ('session.send', '1', '{}', 0, 0, 0)`,
      ),
    ).toThrow(/UNIQUE/);
  });
});

function fails(db: string, sql: string): string {
  try {
    sqlite(db, sql);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error(`应该失败但成功了：${sql}`);
}

function seeded(): string {
  const db = freshDb();
  sqlite(db, `.read ${migration}`);
  sqlite(
    db,
    `INSERT INTO pms (id, name, created_at) VALUES (1, 'pm', 0);
     INSERT INTO conversations (id, kind, pm_id, title, created_at) VALUES (1, 'pm', 1, 'pm', 0);`,
  );
  return db;
}

describe("0001_init.sql：会扩展的枚举不在库里限制，状态列仍然限制", () => {
  it("messages.kind、messages.sender、actions.type 可以写新值（代码里校验）", () => {
    const db = seeded();
    sqlite(
      db,
      `INSERT INTO messages (conversation_id, sender, kind, text, dedupe_key, created_at, updated_at)
         VALUES (1, 'worker', 'card', 'x', 'k1', 0, 0);
       INSERT INTO actions (type, dedupe_key, params, next_attempt_at, created_at, updated_at)
         VALUES ('worktree.create', '1', '{}', 0, 0, 0);`,
    );
    expect(sqlite(db, "SELECT count(*) FROM messages").trim()).toBe("1");
    expect(sqlite(db, "SELECT count(*) FROM actions").trim()).toBe("1");
  });

  it("状态列写错值会被拒", () => {
    const db = seeded();
    expect(
      fails(
        db,
        `INSERT INTO messages (conversation_id, sender, kind, text, dedupe_key, status, created_at, updated_at)
           VALUES (1, 'user', 'text', 'x', 'k1', 'bogus', 0, 0)`,
      ),
    ).toMatch(/CHECK/);
    expect(
      fails(db, `INSERT INTO actions (type, dedupe_key, params, status, next_attempt_at, created_at, updated_at) VALUES ('session.send', '1', '{}', 'bogus', 0, 0, 0)`),
    ).toMatch(/CHECK/);
    expect(
      fails(db, `INSERT INTO agent_sessions (role, vendor_session_id, cwd, status, created_at, updated_at) VALUES ('pm', 'v', '/x', 'bogus', 0, 0)`),
    ).toMatch(/CHECK/);
  });

  it("消息有失败原因列", () => {
    const db = seeded();
    sqlite(
      db,
      `INSERT INTO messages (conversation_id, sender, kind, text, dedupe_key, status, failure_reason, created_at, updated_at)
         VALUES (1, 'user', 'text', 'x', 'k1', 'failed', 'claude_not_found: x', 0, 0)`,
    );
    expect(sqlite(db, "SELECT failure_reason FROM messages").trim()).toBe("claude_not_found: x");
  });
});

describe("0001_init.sql：唯一约束", () => {
  it("同一个对话的同一代会话只有一个", () => {
    const db = seeded();
    sqlite(db, `INSERT INTO agent_sessions (role, conversation_id, vendor_session_id, cwd, generation, created_at, updated_at) VALUES ('pm', 1, 'a', '/x', 1, 0, 0)`);
    sqlite(db, `INSERT INTO agent_sessions (role, conversation_id, vendor_session_id, cwd, generation, created_at, updated_at) VALUES ('pm', 1, 'b', '/x', 2, 0, 0)`);
    expect(
      fails(db, `INSERT INTO agent_sessions (role, conversation_id, vendor_session_id, cwd, generation, created_at, updated_at) VALUES ('pm', 1, 'c', '/x', 2, 0, 0)`),
    ).toMatch(/UNIQUE/);
  });

  it("一个项目经理只有一个私聊；项目群不受限", () => {
    const db = seeded();
    expect(fails(db, `INSERT INTO conversations (kind, pm_id, title, created_at) VALUES ('pm', 1, 'again', 0)`)).toMatch(/UNIQUE/);
    sqlite(
      db,
      `INSERT INTO conversations (kind, pm_id, project_id, title, created_at) VALUES ('project_group', 1, 1, 'g1', 0);
       INSERT INTO conversations (kind, pm_id, project_id, title, created_at) VALUES ('project_group', 1, 2, 'g2', 0);
       INSERT INTO conversations (kind, title, created_at) VALUES ('assistant', 'a', 0);`,
    );
    expect(sqlite(db, "SELECT count(*) FROM conversations").trim()).toBe("4");
  });

  it("重复登记已结束的动作：重置成待执行、次数清零、参数更新；没结束的只更新参数", () => {
    const db = seeded();
    const upsert = (params: string) =>
      sqlite(
        db,
        `INSERT INTO actions (type, dedupe_key, params, next_attempt_at, created_at, updated_at)
           VALUES ('session.send', '42', '${params}', 5, 5, 5)
         ON CONFLICT (type, dedupe_key) DO UPDATE SET
           params = excluded.params,
           status = CASE WHEN status IN ('done', 'failed', 'abandoned') THEN 'pending' ELSE status END,
           attempts = CASE WHEN status IN ('done', 'failed', 'abandoned') THEN 0 ELSE attempts END,
           last_error = CASE WHEN status IN ('done', 'failed', 'abandoned') THEN NULL ELSE last_error END,
           next_attempt_at = CASE WHEN status IN ('done', 'failed', 'abandoned') THEN excluded.next_attempt_at ELSE next_attempt_at END,
           updated_at = excluded.updated_at`,
      );
    upsert('{"v":1}');
    sqlite(db, "UPDATE actions SET status = 'failed', attempts = 3, last_error = 'boom'");
    upsert('{"v":2}');
    expect(sqlite(db, "SELECT status, attempts, last_error IS NULL, params FROM actions").trim()).toBe('pending|0|1|{"v":2}');
    sqlite(db, "UPDATE actions SET status = 'running', attempts = 1");
    upsert('{"v":3}');
    expect(sqlite(db, "SELECT status, attempts, params, count(*) FROM actions").trim()).toBe('running|1|{"v":3}|1');
  });
});

// ---- 0002_projects：用 node:sqlite 和真正的迁移器测 ----

const migrationsDir = fileURLToPath(new URL("../migrations/", import.meta.url));
/** migrations/ 下所有迁移的编号，从小到大。 */
const ALL_VERSIONS = readdirSync(migrationsDir)
  .flatMap((name) => /^(\d+)_.*\.sql$/.exec(name)?.[1] ?? [])
  .map(Number)
  .sort((a, b) => a - b);
const LATEST_VERSION = ALL_VERSIONS.at(-1)!;

const cachedMigrationDirs = new Map<number, string>();

/** 只有编号不超过 version 的迁移的目录：模拟老版本的守护进程建出来的库。 */
function migrationsUpTo(version: number): string {
  const cached = cachedMigrationDirs.get(version);
  if (cached !== undefined) return cached;
  const old = mkdtempSync(join(tmpdir(), `agent-hub-m${version}-`));
  for (const name of readdirSync(migrationsDir)) {
    const match = /^(\d+)_.*\.sql$/.exec(name);
    if (match !== null && Number(match[1]) <= version) copyFileSync(join(migrationsDir, name), join(old, name));
  }
  writeMigrationManifest(old);
  cachedMigrationDirs.set(version, old);
  return old;
}

/** 只有 0001 的迁移目录：模拟 M1 的守护进程建出来的库。 */
function m1MigrationsDir(): string {
  return migrationsUpTo(1);
}

const extraDirs: string[] = [];
const openDbs: Db[] = [];
afterEach(() => {
  for (const db of openDbs.splice(0)) db.close();
  for (const d of extraDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
afterAll(() => {
  for (const d of cachedMigrationDirs.values()) rmSync(d, { recursive: true, force: true });
  cachedMigrationDirs.clear();
});

function open(): Db {
  const db = openDatabase(freshDb());
  openDbs.push(db);
  return db;
}

function tableNames(db: Db): string[] {
  return db
    .all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .map((r) => r.name);
}

/**
 * M1 的库里会有的东西：默认项目经理（mode 是 'default'，带头像和默认模型）、私聊、会话、一条消息、一个动作；
 * 再加一个 mode 已经是 'hands_on' 的项目经理（M1 的列没有约束，什么都能写）和它的私聊会话。
 */
function seedM1(db: Db): void {
  db.exec(`
    INSERT INTO pms (id, name, avatar_file, default_model, persona_file, created_at)
      VALUES (1, '项目经理', 'avatars/pm-1.png', 'claude-opus-5-5', '/s/personas/pm-1.md', 10);
    INSERT INTO pms (id, name, mode, created_at) VALUES (2, '阿周', 'hands_on', 12);
    INSERT INTO conversations (id, kind, pm_id, title, created_at) VALUES (3, 'pm', 2, '阿周', 12);
    INSERT INTO agent_sessions (id, role, conversation_id, vendor_session_id, cwd, created_at, updated_at)
      VALUES (3, 'pm', 3, 'v-3', '/s/pm-home/2', 12, 12);
    INSERT INTO conversations (id, kind, pm_id, title, created_at) VALUES (1, 'pm', 1, '项目经理', 10);
    INSERT INTO agent_sessions (id, role, conversation_id, vendor_session_id, cwd, created_at, updated_at)
      VALUES (1, 'pm', 1, 'v-1', '/s/pm-home/1', 10, 10);
    INSERT INTO messages (conversation_id, session_id, sender, kind, text, dedupe_key, status, created_at, updated_at)
      VALUES (1, 1, 'user', 'text', '你好', 'client:1:a', 'replied', 11, 11);
    INSERT INTO actions (type, dedupe_key, params, status, next_attempt_at, created_at, updated_at)
      VALUES ('session.send', '1', '{"sessionId":1,"messageId":1,"source":"user"}', 'done', 11, 11, 11);
  `);
}

/** M2 的一个项目：项目经理 1 管着项目 1（群 2、群会话 2、主文件夹 /code/foo）。 */
function seedProject(db: Db): void {
  db.exec(`
    INSERT INTO conversations (id, kind, pm_id, title, created_at) VALUES (2, 'project_group', 1, 'foo', 20);
    INSERT INTO projects (id, name, pm_id, conversation_id, created_at, updated_at) VALUES (1, 'foo', 1, 2, 20, 20);
    UPDATE conversations SET project_id = 1 WHERE id = 2;
    INSERT INTO project_folders (project_id, path, is_main, added_at) VALUES (1, '/code/foo', 1, 20);
    INSERT INTO agent_sessions (id, role, conversation_id, pm_id, vendor_session_id, cwd, created_at, updated_at)
      VALUES (2, 'pm', 2, 1, 'v-2', '/code/foo', 20, 20);
  `);
}

function migratedWithPm(upTo?: number): Db {
  const db = open();
  migrate(db, upTo === undefined ? migrationsDir : migrationsUpTo(upTo));
  db.exec(`
    INSERT INTO pms (id, name, created_at) VALUES (1, '小林', 0);
    INSERT INTO conversations (id, kind, pm_id, title, created_at) VALUES (1, 'pm', 1, '小林', 0);
  `);
  return db;
}

describe("0002_projects：从 M1 的库升级", () => {
  it("新表都建出来，user_version 是 2，老数据都在", () => {
    const db = open();
    expect(migrate(db, m1MigrationsDir())).toMatchObject({ to: 1, applied: [1] });
    seedM1(db);

    expect(migrate(db, migrationsUpTo(2))).toMatchObject({ from: 1, to: 2, applied: [2] });
    expect(userVersion(db)).toBe(2);
    expect(tableNames(db)).toEqual([
      "actions",
      "agent_sessions",
      "conversations",
      "handoffs",
      "health",
      "hub_calls",
      "messages",
      "persona_changes",
      "pms",
      "project_folders",
      "projects",
    ]);
    expect(db.all("SELECT * FROM pms ORDER BY id")).toEqual([
      {
        id: 1,
        name: "项目经理",
        avatar_file: "avatars/pm-1.png",
        mode: "manage_only",
        default_model: "claude-opus-5-5",
        persona_file: "/s/personas/pm-1.md",
        persona: null,
        persona_file_hash: null,
        created_at: 10,
      },
      // 已经是两种模式之一的保留
      {
        id: 2,
        name: "阿周",
        avatar_file: null,
        mode: "hands_on",
        default_model: null,
        persona_file: null,
        persona: null,
        persona_file_hash: null,
        created_at: 12,
      },
    ]);
    expect(db.get("SELECT text, status FROM messages")).toEqual({ text: "你好", status: "replied" });
    expect(db.get("SELECT status FROM actions")).toEqual({ status: "done" });
    // 已有的项目经理会话补上 pm_id
    expect(db.all("SELECT id, pm_id FROM agent_sessions ORDER BY id")).toEqual([
      { id: 1, pm_id: 1 },
      { id: 3, pm_id: 2 },
    ]);
  });

  it("升级后项目经理的会话一定有 pm_id", () => {
    const db = open();
    migrate(db, m1MigrationsDir());
    seedM1(db);
    migrate(db, migrationsDir);
    expect(db.all("SELECT id FROM agent_sessions WHERE role = 'pm' AND pm_id IS NULL")).toEqual([]);
  });

  it("M1 里重名的项目经理：后建的改名成“名字-编号”，会话、对话的引用不变", () => {
    const db = open();
    migrate(db, m1MigrationsDir());
    seedM1(db);
    db.exec(`
      INSERT INTO pms (id, name, created_at) VALUES (5, '项目经理', 20);
      INSERT INTO conversations (id, kind, pm_id, title, created_at) VALUES (5, 'pm', 5, '项目经理', 20);
    `);
    migrate(db, migrationsDir);
    expect(db.all("SELECT id, name FROM pms ORDER BY id")).toEqual([
      { id: 1, name: "项目经理" },
      { id: 2, name: "阿周" },
      { id: 5, name: "项目经理-5" },
    ]);
    expect(db.get("SELECT pm_id FROM conversations WHERE id = 5")).toEqual({ pm_id: 5 });
  });

  it("升级前把库复制一份 hub.sqlite.bak-<旧版本>-<时间>，内容是升级前的", () => {
    const db = open();
    migrate(db, m1MigrationsDir());
    seedM1(db);
    migrate(db, migrationsUpTo(2), { now: () => Date.UTC(2026, 10, 3, 9, 8, 7) });
    const backups = readdirSync(dir!).filter((f) => f.includes(".bak-"));
    expect(backups).toEqual(["hub.sqlite.bak-1-20261103T090807Z"]);
    const backup = openDatabase(join(dir!, backups[0]!));
    try {
      expect(userVersion(backup)).toBe(1);
      expect(backup.get("SELECT mode FROM pms WHERE id = 1")).toEqual({ mode: "default" });
    } finally {
      backup.close();
    }
  });

  it("空库、没有要跑的迁移、内存库都不备份", () => {
    const db = open();
    migrate(db, migrationsDir);
    migrate(db, migrationsDir);
    expect(readdirSync(dir!).filter((f) => f.includes(".bak-"))).toEqual([]);
    const memory = openDatabase(":memory:");
    try {
      migrate(memory, m1MigrationsDir());
      expect(migrate(memory, migrationsDir)).toMatchObject({ applied: ALL_VERSIONS.slice(1) });
    } finally {
      memory.close();
    }
  });

  it("重建 pms 之后外键照常生效，也没有悬空的引用", () => {
    const db = open();
    migrate(db, m1MigrationsDir());
    seedM1(db);
    migrate(db, migrationsDir);
    expect(db.all("PRAGMA foreign_key_check")).toEqual([]);
    expect(db.get<{ foreign_keys: number }>("PRAGMA foreign_keys")?.foreign_keys).toBe(1);
    expect(() => db.run("INSERT INTO conversations (kind, pm_id, title, created_at) VALUES ('pm', 99, 'x', 0)")).toThrow(/FOREIGN KEY/);
    expect(() => db.run("DELETE FROM pms WHERE id = 1")).toThrow(/FOREIGN KEY/);
  });

  it("重复迁移什么也不做", () => {
    const db = open();
    migrate(db, m1MigrationsDir());
    seedM1(db);
    migrate(db, migrationsUpTo(2));
    expect(migrate(db, migrationsUpTo(2))).toEqual({ from: 2, to: 2, applied: [] });
    expect(db.get("SELECT count(*) AS n FROM pms")).toEqual({ n: 2 });
  });

  it("空库连跑全部迁移没有报错", () => {
    const db = open();
    expect(migrate(db, migrationsDir)).toEqual({ from: 0, to: LATEST_VERSION, applied: ALL_VERSIONS });
  });

  it("新建的项目经理默认只管理（0002 当时的列）", () => {
    const db = migratedWithPm(2);
    expect(db.get("SELECT mode FROM pms WHERE id = 1")).toEqual({ mode: "manage_only" });
  });
});

describe("0002_projects：约束", () => {
  it("模式只能是两种之一（0002 当时的列，插入和修改都查）", () => {
    const db = migratedWithPm(2);
    expect(() => db.run("INSERT INTO pms (name, mode, created_at) VALUES ('阿周', 'foo', 0)")).toThrow(/CHECK/);
    expect(() => db.run("UPDATE pms SET mode = 'default' WHERE id = 1")).toThrow(/CHECK/);
    db.run("UPDATE pms SET mode = 'hands_on' WHERE id = 1");
  });

  it("项目经理名字唯一", () => {
    const db = migratedWithPm();
    expect(() => db.run("INSERT INTO pms (name, created_at) VALUES ('小林', 0)")).toThrow(/UNIQUE/);
  });

  it("一个项目只有一个群；一个群只属于一个项目", () => {
    const db = migratedWithPm();
    seedProject(db);
    expect(() =>
      db.run("INSERT INTO conversations (kind, pm_id, project_id, title, created_at) VALUES ('project_group', 1, 1, 'foo again', 0)"),
    ).toThrow(/UNIQUE/);
    expect(() =>
      db.run("INSERT INTO projects (name, pm_id, conversation_id, created_at, updated_at) VALUES ('bar', 1, 2, 0, 0)"),
    ).toThrow(/UNIQUE/);
  });

  it("一个项目只有一个主文件夹；主文件夹不能标移除；同一个文件夹不能重复挂，移除后可以再挂", () => {
    const db = migratedWithPm();
    seedProject(db);
    expect(() => db.run("INSERT INTO project_folders (project_id, path, is_main, added_at) VALUES (1, '/code/foo2', 1, 0)")).toThrow(
      /UNIQUE/,
    );
    expect(() => db.run("UPDATE project_folders SET removed_at = 1 WHERE is_main = 1")).toThrow(/CHECK/);
    db.run("INSERT INTO project_folders (project_id, path, added_at) VALUES (1, '/code/docs', 0)");
    expect(() => db.run("INSERT INTO project_folders (project_id, path, added_at) VALUES (1, '/code/docs', 0)")).toThrow(/UNIQUE/);
    db.run("UPDATE project_folders SET removed_at = 5 WHERE path = '/code/docs'");
    db.run("INSERT INTO project_folders (project_id, path, added_at) VALUES (1, '/code/docs', 6)");
  });

  it("性格设定修改记录：0002 模式只能是两种之一，最新版本能指向被撤销的那一条", () => {
    const db2 = migratedWithPm(2);
    db2.run(
      `INSERT INTO persona_changes (id, pm_id, actor, text_before, text_after, mode_before, mode_after, created_at)
       VALUES (1, 1, 'pm', 'a', 'b', 'manage_only', 'hands_on', 0)`,
    );
    expect(() =>
      db2.run(
        `INSERT INTO persona_changes (pm_id, actor, text_before, text_after, mode_before, mode_after, created_at)
         VALUES (1, 'pm', 'a', 'b', 'default', 'hands_on', 0)`,
      ),
    ).toThrow(/CHECK/);
    const db = migratedWithPm();
    db.run(
      `INSERT INTO persona_changes (id, pm_id, actor, text_before, text_after, created_at)
       VALUES (1, 1, 'pm', 'a', 'b', 0)`,
    );
    db.run(
      `INSERT INTO persona_changes (pm_id, actor, text_before, text_after, revert_of, created_at)
       VALUES (1, 'user', 'b', 'a', 1, 0)`,
    );
    expect(() =>
      db.run(
        `INSERT INTO persona_changes (pm_id, actor, text_before, text_after, revert_of, created_at)
         VALUES (1, 'user', 'a', 'b', 99, 0)`,
      ),
    ).toThrow(/FOREIGN KEY/);
  });

  it("交接和 hub 调用记录指向真实的项目、会话", () => {
    const db = migratedWithPm();
    seedProject(db);
    db.exec(`
      INSERT INTO pms (id, name, created_at) VALUES (2, '阿周', 0);
      INSERT INTO agent_sessions (id, role, conversation_id, pm_id, vendor_session_id, cwd, generation, created_at, updated_at)
        VALUES (3, 'pm', 2, 2, 'v-3', '/code/foo', 2, 0, 0);
      INSERT INTO handoffs (project_id, from_session_id, to_session_id, from_pm_id, to_pm_id, file, reason, created_at)
        VALUES (1, 2, 3, 1, 2, '/s/handoffs/1/x.md', 'reassign', 0);
      INSERT INTO hub_calls (session_id, command, args, ok, result, created_at)
        VALUES (2, 'project.assign', '{"project":"foo","to":"阿周","handoff":"..."}', 1, '已交给阿周', 0);
      INSERT INTO hub_calls (session_id, command, args, ok, error_code, result, created_at)
        VALUES (2, 'project.attach', '{}', 0, 'not_found', '没有叫 bar 的项目', 0);
    `);
    expect(() =>
      db.run(
        `INSERT INTO handoffs (project_id, from_session_id, to_session_id, from_pm_id, to_pm_id, file, reason, created_at)
         VALUES (9, 2, 3, 1, 2, 'x', 'reassign', 0)`,
      ),
    ).toThrow(/FOREIGN KEY/);
    expect(() => db.run("INSERT INTO hub_calls (session_id, command, args, ok, result, created_at) VALUES (9, 'status', '{}', 1, '', 0)")).toThrow(
      /FOREIGN KEY/,
    );
    expect(() => db.run("INSERT INTO hub_calls (session_id, command, args, ok, result, created_at) VALUES (2, 'status', '{}', 2, '', 0)")).toThrow(
      /CHECK/,
    );
    expect(() => db.run("UPDATE agent_sessions SET pm_id = 99 WHERE id = 2")).toThrow(/FOREIGN KEY/);
  });
});

describe("0002_projects：审查补的约束", () => {
  it("is_main 只能是 0 或 1", () => {
    const db = migratedWithPm();
    seedProject(db);
    expect(() => db.run("INSERT INTO project_folders (project_id, path, is_main, added_at) VALUES (1, '/code/x', 2, 0)")).toThrow(/CHECK/);
  });

  it("修改记录的 mode_after 只能是两种之一（0002 当时的列）", () => {
    const db = migratedWithPm(2);
    expect(() =>
      db.run(
        `INSERT INTO persona_changes (pm_id, actor, text_before, text_after, mode_before, mode_after, created_at)
         VALUES (1, 'pm', 'a', 'b', 'manage_only', 'default', 0)`,
      ),
    ).toThrow(/CHECK/);
  });

  it("各个外键：项目、文件夹、修改记录、交接都指向真实的行", () => {
    const db = migratedWithPm();
    seedProject(db);
    db.run("INSERT INTO conversations (id, kind, pm_id, title, created_at) VALUES (9, 'project_group', 1, 'bar', 0)");
    const cases: [string, string][] = [
      ["projects.pm_id", "INSERT INTO projects (name, pm_id, conversation_id, created_at, updated_at) VALUES ('bar', 99, 9, 0, 0)"],
      // 项目经理 1 已经有一个进行中的项目（0003 起只能有一个），这条用归档的
      [
        "projects.conversation_id",
        "INSERT INTO projects (name, status, pm_id, conversation_id, created_at, updated_at) VALUES ('bar', 'archived', 1, 99, 0, 0)",
      ],
      ["project_folders.project_id", "INSERT INTO project_folders (project_id, path, added_at) VALUES (99, '/x', 0)"],
      [
        "persona_changes.pm_id",
        "INSERT INTO persona_changes (pm_id, actor, text_before, text_after, created_at) VALUES (99, 'pm', 'a', 'b', 0)",
      ],
      [
        "persona_changes.session_id",
        "INSERT INTO persona_changes (pm_id, actor, session_id, text_before, text_after, created_at) VALUES (1, 'pm', 99, 'a', 'b', 0)",
      ],
      [
        "handoffs.from_session_id",
        "INSERT INTO handoffs (project_id, from_session_id, to_session_id, from_pm_id, to_pm_id, file, reason, created_at) VALUES (1, 99, 2, 1, 1, 'x', 'reassign', 0)",
      ],
      [
        "handoffs.to_session_id",
        "INSERT INTO handoffs (project_id, from_session_id, to_session_id, from_pm_id, to_pm_id, file, reason, created_at) VALUES (1, 2, 99, 1, 1, 'x', 'reassign', 0)",
      ],
      [
        "handoffs.from_pm_id",
        "INSERT INTO handoffs (project_id, from_session_id, to_session_id, from_pm_id, to_pm_id, file, reason, created_at) VALUES (1, 2, 2, 99, 1, 'x', 'reassign', 0)",
      ],
      [
        "handoffs.to_pm_id",
        "INSERT INTO handoffs (project_id, from_session_id, to_session_id, from_pm_id, to_pm_id, file, reason, created_at) VALUES (1, 2, 2, 1, 99, 'x', 'reassign', 0)",
      ],
    ];
    for (const [name, sql] of cases) expect(() => db.run(sql), name).toThrow(/FOREIGN KEY/);
  });

  it("pms 有 persona_file_hash 列：上次成功写入文件的内容哈希，新建的是 NULL", () => {
    const db = migratedWithPm();
    expect(db.get("SELECT persona_file_hash FROM pms WHERE id = 1")).toEqual({ persona_file_hash: null });
    db.run("UPDATE pms SET persona_file_hash = 'abc' WHERE id = 1");
  });
});

// ---- 0003_pm_conversation：一个项目经理就是一个会话（11-03）----

/**
 * M2 开发时的库（user_version 2）：seedM1 的两个项目经理和私聊，再加一个项目群 foo（项目 1，群 2），
 * 交接过一次（群会话 2 属于项目经理 1，第 2 代会话 4 属于阿周），群里一条已回复、一条还在排队的消息（动作还没执行），
 * 阿周私聊里一条“交给了你”的系统消息，一条交接文件记录、一条 hub 调用、一条性格设定修改。
 */
function m2DevDb(): Db {
  const db = open();
  migrate(db, m1MigrationsDir());
  seedM1(db);
  migrate(db, migrationsUpTo(2));
  db.exec(`
    INSERT INTO conversations (id, kind, pm_id, title, created_at) VALUES (2, 'project_group', 1, 'foo', 20);
    INSERT INTO projects (id, name, pm_id, conversation_id, created_at, updated_at) VALUES (1, 'foo', 2, 2, 20, 30);
    UPDATE conversations SET project_id = 1 WHERE id = 2;
    INSERT INTO project_folders (project_id, path, is_main, added_at) VALUES (1, '/code/foo', 1, 20);
    INSERT INTO project_folders (project_id, path, is_main, added_at) VALUES (1, '/code/docs', 0, 21);
    INSERT INTO agent_sessions (id, role, conversation_id, pm_id, vendor_session_id, cwd, add_dirs, generation, status, created_at, updated_at)
      VALUES (2, 'pm', 2, 1, 'v-2', '/code/foo', '["/code/docs"]', 1, 'ended', 20, 30);
    INSERT INTO agent_sessions (id, role, conversation_id, pm_id, vendor_session_id, cwd, add_dirs, generation, status, created_at, updated_at)
      VALUES (4, 'pm', 2, 2, 'v-4', '/code/foo', '["/code/docs"]', 2, 'idle', 30, 30);
    INSERT INTO handoffs (project_id, from_session_id, to_session_id, from_pm_id, to_pm_id, file, reason, created_at)
      VALUES (1, 2, 4, 1, 2, '/s/handoffs/1/1-x.md', 'reassign', 30);
    INSERT INTO messages (conversation_id, session_id, sender, kind, text, dedupe_key, status, created_at, updated_at)
      VALUES (2, 2, 'user', 'text', '这个文件夹里有什么', 'client:2:a', 'replied', 22, 23);
    INSERT INTO messages (conversation_id, session_id, sender, kind, text, dedupe_key, status, created_at, updated_at)
      VALUES (2, 4, 'user', 'text', '发布日期是哪天', 'client:2:b', 'queued', 31, 31);
    INSERT INTO messages (conversation_id, session_id, sender, kind, text, meta, dedupe_key, status, created_at, updated_at)
      VALUES (3, 3, 'system', 'text', '【系统】项目经理把 foo 交给了你',
              '{"event":"project.reassigned","projectId":1,"handoffId":1,"fromPmId":1,"toPmId":2}', 'system:3:project.reassigned:1', 'replied', 30, 32);
    INSERT INTO actions (type, dedupe_key, params, status, next_attempt_at, created_at, updated_at)
      VALUES ('session.send', '3', '{"sessionId":4,"messageId":3,"source":"user"}', 'pending', 31, 31, 31);
    INSERT INTO hub_calls (session_id, command, args, ok, result, created_at)
      VALUES (2, 'project.assign', '{"project":"foo","to":"阿周"}', 1, '已交给阿周', 30);
    INSERT INTO persona_changes (pm_id, actor, session_id, text_before, text_after, mode_before, mode_after, created_at)
      VALUES (1, 'pm', 2, 'a', 'b', 'manage_only', 'manage_only', 25);
  `);
  return db;
}

function rowCounts(db: Db): Record<string, number> {
  return Object.fromEntries(tableNames(db).map((t) => [t, db.get<{ n: number }>(`SELECT count(*) AS n FROM ${t}`)!.n]));
}

describe("0003_pm_conversation：从 M2 开发时的库升级", () => {
  it("一行不删：老群、群里的消息、交接、hub 调用都还在；老群的项目标归档，群里的会话标已结束，私聊不动", () => {
    const db = m2DevDb();
    const before = rowCounts(db);
    const messagesBefore = db.all("SELECT * FROM messages ORDER BY id");

    expect(migrate(db, migrationsUpTo(3), { now: () => Date.UTC(2026, 10, 3, 12, 0, 0) })).toMatchObject({ from: 2, to: 3, applied: [3] });

    expect(rowCounts(db)).toEqual(before);
    expect(db.all("SELECT * FROM messages ORDER BY id")).toEqual(messagesBefore);
    expect(db.get("SELECT status FROM projects WHERE id = 1")).toEqual({ status: "archived" });
    expect(db.all("SELECT id, status FROM agent_sessions ORDER BY id")).toEqual([
      { id: 1, status: "idle" },
      { id: 2, status: "ended" },
      { id: 3, status: "idle" },
      { id: 4, status: "ended" },
    ]);
    expect(db.all("SELECT path, is_main, removed_at FROM project_folders ORDER BY id")).toEqual([
      { path: "/code/foo", is_main: 1, removed_at: null },
      { path: "/code/docs", is_main: 0, removed_at: null },
    ]);
    expect(db.all("PRAGMA foreign_key_check")).toEqual([]);
  });

  it("升级前把库备份成 hub.sqlite.bak-2-<时间>，里面还是升级前的样子", () => {
    const db = m2DevDb();
    migrate(db, migrationsDir, { now: () => Date.UTC(2026, 10, 3, 12, 0, 0) });
    const backups = readdirSync(dir!).filter((f) => f.startsWith("hub.sqlite.bak-2-"));
    expect(backups).toEqual(["hub.sqlite.bak-2-20261103T120000Z"]);
    const backup = openDatabase(join(dir!, backups[0]!));
    try {
      expect(userVersion(backup)).toBe(2);
      expect(backup.get("SELECT status FROM projects WHERE id = 1")).toEqual({ status: "active" });
    } finally {
      backup.close();
    }
  });

  it("升级后账本：网页上看不到老群和归档的项目；项目经理的会话照常能聊；老群的主文件夹能在私聊里拿来建项目", () => {
    const db = m2DevDb();
    migrate(db, migrationsDir);
    const root = mkdtempSync(join(tmpdir(), "agent-hub-m3-ledger-"));
    extraDirs.push(root);
    const ledger = createLedger(db, { pmHomeRoot: join(root, "pm-home"), resolveFolder: (p) => p });

    const snapshot = ledger.snapshot();
    expect(snapshot.conversations.map((c) => c.conversation.id)).toEqual([1, 3]);
    expect(snapshot.projects).toEqual([]);
    expect(snapshot.folders).toEqual([]);
    expect(snapshot.sessions.map((s) => s.sessionId)).toEqual([1, 3]);
    // 阿周私聊里那条老的“交给了你”系统消息照常显示
    expect(snapshot.conversations.find((c) => c.conversation.id === 3)!.messages.map((m) => m.sender)).toEqual(["system"]);
    expect(() => ledger.postUserMessage({ conversationId: 2, clientId: "c", text: "还在吗" })).toThrow(ConversationNotFoundError);
    expect(() => ledger.requestStop(2)).toThrow(ConversationNotFoundError);
    // 翻老群的更早消息、重试老群里失败的消息：也当老群不存在，什么也不登记
    expect(() => ledger.messagesBefore(2, 99)).toThrow(ConversationNotFoundError);
    db.run("UPDATE messages SET status = 'failed' WHERE id = 3");
    const actionsBefore = db.all("SELECT * FROM actions ORDER BY id");
    expect(() => ledger.retryMessage(3)).toThrow(LedgerRequestError);
    expect(() => ledger.retryMessage(3)).toThrow(/没有编号 3 的消息/);
    expect(db.all("SELECT * FROM actions ORDER BY id")).toEqual(actionsBefore);
    expect(db.get("SELECT status FROM messages WHERE id = 3")).toEqual({ status: "failed" });

    const { messageId } = ledger.postUserMessage({ conversationId: 1, clientId: "c1", text: "在吗" });
    expect(db.get("SELECT session_id, status FROM messages WHERE id = ?", messageId)).toEqual({ session_id: 1, status: "queued" });
    expect(db.get("SELECT params FROM actions WHERE type = 'session.send' AND dedupe_key = ?", `1:${messageId}`)).toEqual({
      params: JSON.stringify({ sessionId: 1, messageId, source: "user" }),
    });

    const created = ledger.hubCall(1, "project.create", { folder: "/code/foo" });
    expect(created.data.project).toMatchObject({ name: "foo", pmId: 1, conversationId: 1, status: "active" });
    expect(db.get("SELECT cwd, add_dirs FROM agent_sessions WHERE id = 1")).toEqual({ cwd: "/code/foo", add_dirs: "[]" });
  });
});

describe("0003_pm_conversation：约束", () => {
  it("一个项目经理同时只有一个进行中的项目；归档的不算", () => {
    const db = migratedWithPm();
    db.exec(`
      INSERT INTO conversations (id, kind, pm_id, title, created_at) VALUES (2, 'project_group', 1, 'old', 0);
      INSERT INTO projects (id, name, status, pm_id, conversation_id, created_at, updated_at) VALUES (1, 'old', 'archived', 1, 2, 0, 0);
    `);
    db.run("INSERT INTO projects (id, name, pm_id, conversation_id, created_at, updated_at) VALUES (2, 'foo', 1, 1, 0, 0)");
    db.run("INSERT INTO conversations (id, kind, pm_id, title, created_at) VALUES (3, 'project_group', 1, 'bar', 0)");
    expect(() => db.run("INSERT INTO projects (name, pm_id, conversation_id, created_at, updated_at) VALUES ('bar', 1, 3, 0, 0)")).toThrow(
      /UNIQUE/,
    );
    // 一个对话也只挂一个项目
    db.run("INSERT INTO pms (id, name, created_at) VALUES (2, '阿周', 0)");
    expect(() => db.run("INSERT INTO projects (name, pm_id, conversation_id, created_at, updated_at) VALUES ('baz', 2, 1, 0, 0)")).toThrow(
      /UNIQUE/,
    );
  });

  it("项目名可以重复；主文件夹路径的唯一不在库里限制（账本只拦进行中的项目）", () => {
    const db = migratedWithPm();
    db.exec(`
      INSERT INTO pms (id, name, created_at) VALUES (2, '阿周', 0);
      INSERT INTO conversations (id, kind, pm_id, title, created_at) VALUES (2, 'pm', 2, '阿周', 0);
      INSERT INTO projects (id, name, pm_id, conversation_id, created_at, updated_at) VALUES (1, 'app', 1, 1, 0, 0);
      INSERT INTO projects (id, name, pm_id, conversation_id, created_at, updated_at) VALUES (2, 'app', 2, 2, 0, 0);
      INSERT INTO project_folders (project_id, path, is_main, added_at) VALUES (1, '/code/app', 1, 0);
      INSERT INTO project_folders (project_id, path, is_main, added_at) VALUES (2, '/code/app', 1, 0);
    `);
    expect(db.get("SELECT count(*) AS n FROM project_folders WHERE path = '/code/app'")).toEqual({ n: 2 });
    // 最新的库里也没有（11-04：同一个文件夹可以有多个项目经理，各管各的项目）：项目、文件夹上只剩这几个唯一索引
    const unique = db
      .all<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name IN ('projects', 'project_folders') AND sql LIKE 'CREATE UNIQUE%' ORDER BY name",
      )
      .map((r) => r.name);
    expect(unique).toEqual(["project_folders_attached", "project_folders_one_main", "projects_active_pm"]);
  });
});

/**
 * 升级后这张表里升级前就有的那几列：之后的迁移给老表加的列（比如 0028 的 workers.review_json）不是老数据，不比；
 * 老列被删、被改值照样比得出来。old 是升级前读出来的行，空表就原样返回。
 */
// Columns removed by 0065_drop_pm_modes.sql; historical upgrade-to-latest assertions project out only these known drops.
const DROPPED_COLUMNS_IN_LATEST: Partial<Record<string, ReadonlySet<string>>> = {
  pms: new Set(["mode"]),
  persona_changes: new Set(["mode_before", "mode_after"]),
};

function withoutDroppedColumns(table: string, rows: readonly Record<string, unknown>[]): Record<string, unknown>[] {
  const dropped = DROPPED_COLUMNS_IN_LATEST[table];
  if (dropped === undefined) return [...rows];
  return rows.map((row) => Object.fromEntries(Object.entries(row).filter(([k]) => !dropped.has(k))));
}

function rowsInOldShape(db: Db, table: string, old: readonly unknown[]): unknown[] {
  const rows = db.all<Record<string, unknown>>(`SELECT * FROM ${table} ORDER BY rowid`);
  const first = old[0] as Record<string, unknown> | undefined;
  if (first === undefined) return rows;
  const keys = Object.keys(first);
  return rows.map((r) => Object.fromEntries(keys.map((k) => [k, r[k]])));
}

// ---- 0004_workers ----

/**
 * M2 发布时的库（user_version 3）：m2DevDb 升到 3，再给项目经理 1 建一个进行中的项目 2（挂在它的私聊 1 上，主文件夹 /code/bar），
 * 私聊里一条项目已建好的系统消息、一个 hub 调用。
 */
function m2Db(): Db {
  const db = m2DevDb();
  migrate(db, migrationsUpTo(3));
  db.exec(`
    INSERT INTO projects (id, name, pm_id, conversation_id, created_at, updated_at) VALUES (2, 'bar', 1, 1, 40, 40);
    INSERT INTO project_folders (project_id, path, is_main, added_at) VALUES (2, '/code/bar', 1, 40);
    UPDATE agent_sessions SET cwd = '/code/bar' WHERE id = 1;
    INSERT INTO messages (conversation_id, sender, kind, text, meta, dedupe_key, created_at, updated_at)
      VALUES (1, 'system', 'text', '项目已建好', '{"event":"project.created","projectId":2}', 'system:1:project.created:2', 40, 40);
    INSERT INTO hub_calls (session_id, command, args, ok, result, created_at) VALUES (1, 'project.create', '{"folder":"/code/bar"}', 1, '已建好', 40);
  `);
  return db;
}

/** 0004 之后：项目经理 1 在项目 2 上派一个 Worker（对话 10、会话 10、Worker 1）。 */
function insertWorker(db: Db, over: Record<string, unknown> = {}): void {
  db.exec(`
    INSERT INTO conversations (id, kind, pm_id, project_id, title, created_at) VALUES (10, 'worker', 1, 2, '修 X', 50);
    INSERT INTO agent_sessions (id, role, conversation_id, worker_id, vendor_session_id, cwd, created_at, updated_at)
      VALUES (10, 'worker', 10, 1, 'v-10', '/h/worktrees/2/1', 50, 50);
  `);
  const row: Record<string, unknown> = {
    id: 1,
    project_id: 2,
    pm_id: 1,
    pm_conversation_id: 1,
    worker_conversation_id: 10,
    title: "修 X",
    task: "把 X 修好",
    model: null,
    readonly: 0,
    workspace: "worktree",
    branch: "hub/1-修-x",
    worktree_path: "/h/worktrees/2/1",
    base_commit: null,
    status: "open",
    created_at: 50,
    updated_at: 50,
    ...over,
  };
  const cols = Object.keys(row);
  db.run(`INSERT INTO workers (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`, ...(Object.values(row) as never[]));
}

describe("0004_workers：从 M2 的库升级", () => {
  it("user_version 升到 4，老数据一行不少、一个字不变；多了空的 workers 表", () => {
    const db = m2Db();
    const before = rowCounts(db);
    const dump = Object.fromEntries(tableNames(db).map((t) => [t, db.all(`SELECT * FROM ${t} ORDER BY rowid`)]));

    expect(migrate(db, migrationsUpTo(4))).toMatchObject({ from: 3, to: 4, applied: [4] });

    expect(userVersion(db)).toBe(4);
    expect(rowCounts(db)).toEqual({ ...before, workers: 0 });
    // 值一个不变；只有 agent_sessions、messages 的 ticket_id 改名 worker_id（位置不变）
    const renamed = (rows: unknown[]) =>
      rows.map((r) => Object.fromEntries(Object.entries(r as Record<string, unknown>).map(([k, v]) => [k === "ticket_id" ? "worker_id" : k, v])));
    for (const [table, rows] of Object.entries(dump)) expect(db.all(`SELECT * FROM ${table} ORDER BY rowid`)).toEqual(renamed(rows));
    const columns = (table: string) => db.all<{ name: string }>(`SELECT name FROM pragma_table_info('${table}') ORDER BY cid`).map((c) => c.name);
    for (const table of ["agent_sessions", "messages"]) {
      expect(columns(table)).toContain("worker_id");
      expect(columns(table)).not.toContain("ticket_id");
    }
    expect(Object.keys(dump.agent_sessions![0] as object)).toContain("ticket_id");
    expect(db.all("PRAGMA foreign_key_check")).toEqual([]);
    expect(db.get<{ foreign_keys: number }>("PRAGMA foreign_keys")?.foreign_keys).toBe(1);
  });

  it("升级前把库备份成 hub.sqlite.bak-3-<时间>，里面还是升级前的样子", () => {
    const db = m2Db();
    migrate(db, migrationsDir, { now: () => Date.UTC(2026, 10, 4, 8, 0, 0) });
    expect(readdirSync(dir!).filter((f) => f.startsWith("hub.sqlite.bak-3-"))).toEqual(["hub.sqlite.bak-3-20261104T080000Z"]);
    const backup = openDatabase(join(dir!, "hub.sqlite.bak-3-20261104T080000Z"));
    try {
      expect(userVersion(backup)).toBe(3);
      expect(tableNames(backup)).not.toContain("workers");
      expect(backup.get("SELECT count(*) AS n FROM messages")).toEqual({ n: 5 });
    } finally {
      backup.close();
    }
  });

  it("重复执行什么也不做，不再备份", () => {
    const db = m2Db();
    const upTo4 = migrationsUpTo(4);
    migrate(db, upTo4);
    insertWorker(db);
    const backups = readdirSync(dir!).filter((f) => f.includes(".bak-"));
    expect(migrate(db, upTo4)).toEqual({ from: 4, to: 4, applied: [] });
    expect(readdirSync(dir!).filter((f) => f.includes(".bak-"))).toEqual(backups);
    expect(db.get("SELECT count(*) AS n FROM workers")).toEqual({ n: 1 });
  });

  it("重建 conversations 后索引还在：一个项目经理只有一个私聊，一个项目只有一个群；别的表指向它的外键照常生效", () => {
    const db = m2Db();
    migrate(db, migrationsDir);
    const indexes = db
      .all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'conversations' AND sql IS NOT NULL ORDER BY name")
      .map((r) => r.name);
    expect(indexes).toEqual(["conversations_pm_private", "conversations_project_group"]);
    expect(() => db.run("INSERT INTO conversations (kind, pm_id, title, created_at) VALUES ('pm', 1, 'x', 0)")).toThrow(/UNIQUE/);
    expect(() => db.run("INSERT INTO conversations (kind, pm_id, project_id, title, created_at) VALUES ('project_group', 1, 1, 'x', 0)")).toThrow(
      /UNIQUE/,
    );
    expect(() => db.run("INSERT INTO conversations (kind, pm_id, title, created_at) VALUES ('pm', 99, 'x', 0)")).toThrow(/FOREIGN KEY/);
    expect(() => db.run("DELETE FROM conversations WHERE id = 1")).toThrow(/FOREIGN KEY/);
    expect(() =>
      db.run("INSERT INTO messages (conversation_id, sender, kind, text, dedupe_key, created_at, updated_at) VALUES (99, 'user', 'text', 'x', 'k', 0, 0)"),
    ).toThrow(/FOREIGN KEY/);
  });

  it("升级后账本照常：快照、发消息、项目经理的会话都在", () => {
    const db = m2Db();
    migrate(db, migrationsDir);
    const root = mkdtempSync(join(tmpdir(), "agent-hub-m4-ledger-"));
    extraDirs.push(root);
    const ledger = createLedger(db, { pmHomeRoot: join(root, "pm-home"), resolveFolder: (p) => p });
    expect(ledger.snapshot().conversations.map((c) => c.conversation.id)).toEqual([1, 3]);
    expect(ledger.snapshot().projects.map((p) => p.id)).toEqual([2]);
    const { messageId } = ledger.postUserMessage({ conversationId: 1, clientId: "c1", text: "在吗" });
    expect(db.get("SELECT session_id, status FROM messages WHERE id = ?", messageId)).toEqual({ session_id: 1, status: "queued" });
  });
});

describe("0004_workers：约束", () => {
  function migratedM2(): Db {
    const db = m2Db();
    migrate(db, migrationsUpTo(4));
    return db;
  }

  it("对话可以是 worker；别的新取值仍然被拒", () => {
    const db = migratedM2();
    db.run("INSERT INTO conversations (kind, pm_id, project_id, title, created_at) VALUES ('worker', 1, 2, '修 X', 0)");
    // Worker 的对话一个项目经理可以有好几个
    db.run("INSERT INTO conversations (kind, pm_id, project_id, title, created_at) VALUES ('worker', 1, 2, '修 Y', 0)");
    expect(() => db.run("INSERT INTO conversations (kind, title, created_at) VALUES ('ticket', 'x', 0)")).toThrow(/CHECK/);
  });

  it("workers 表：所有列都在，默认 open、不只读；读回来和写进去一样", () => {
    const db = migratedM2();
    insertWorker(db);
    expect(db.get("SELECT * FROM workers WHERE id = 1")).toEqual({
      id: 1,
      project_id: 2,
      pm_id: 1,
      pm_conversation_id: 1,
      worker_conversation_id: 10,
      title: "修 X",
      task: "把 X 修好",
      model: null,
      readonly: 0,
      workspace: "worktree",
      branch: "hub/1-修-x",
      worktree_path: "/h/worktrees/2/1",
      base_commit: null,
      status: "open",
      created_at: 50,
      updated_at: 50,
    });
    db.run("UPDATE workers SET base_commit = 'abc123', status = 'ended' WHERE id = 1");
    db.run("INSERT INTO conversations (id, kind, pm_id, project_id, title, created_at) VALUES (11, 'worker', 1, 2, '查 Y', 0)");
    db.run(
      "INSERT INTO workers (project_id, pm_id, pm_conversation_id, worker_conversation_id, title, task, workspace, created_at, updated_at) VALUES (2, 1, 1, 11, '查 Y', '看看 Y', 'main', 0, 0)",
    );
    expect(db.get("SELECT status, readonly, branch, worktree_path, base_commit FROM workers WHERE id = 2")).toEqual({
      status: "open",
      readonly: 0,
      branch: null,
      worktree_path: null,
      base_commit: null,
    });
  });

  it("Worker 的状态、在哪干活、只读只能是规定的值", () => {
    const db = migratedM2();
    expect(() => insertWorker(db, { status: "done" })).toThrow(/CHECK/);
    db.exec("DELETE FROM agent_sessions WHERE id = 10; DELETE FROM conversations WHERE id = 10;");
    expect(() => insertWorker(db, { workspace: "elsewhere" })).toThrow(/CHECK/);
    db.exec("DELETE FROM agent_sessions WHERE id = 10; DELETE FROM conversations WHERE id = 10;");
    expect(() => insertWorker(db, { readonly: 2 })).toThrow(/CHECK/);
  });

  it("在主文件夹里干活的 Worker 没有分支、worktree、起点提交", () => {
    const db = migratedM2();
    expect(() => insertWorker(db, { workspace: "main" })).toThrow(/CHECK/);
    db.exec("DELETE FROM agent_sessions WHERE id = 10; DELETE FROM conversations WHERE id = 10;");
    insertWorker(db, { workspace: "main", branch: null, worktree_path: null });
    expect(db.get("SELECT workspace FROM workers WHERE id = 1")).toEqual({ workspace: "main" });
  });

  it("一个 Worker 对话只属于一个 Worker；项目、项目经理、对话都得是真的", () => {
    const db = migratedM2();
    insertWorker(db);
    expect(() =>
      db.run(
        "INSERT INTO workers (project_id, pm_id, pm_conversation_id, worker_conversation_id, title, task, workspace, created_at, updated_at) VALUES (2, 1, 1, 10, 'x', 'y', 'main', 0, 0)",
      ),
    ).toThrow(/UNIQUE/);
    const bad = (cols: string) =>
      db.run(
        `INSERT INTO workers (project_id, pm_id, pm_conversation_id, worker_conversation_id, title, task, workspace, created_at, updated_at) VALUES (${cols}, 'x', 'y', 'main', 0, 0)`,
      );
    db.run("INSERT INTO conversations (id, kind, pm_id, project_id, title, created_at) VALUES (12, 'worker', 1, 2, 'z', 0)");
    expect(() => bad("99, 1, 1, 12")).toThrow(/FOREIGN KEY/);
    expect(() => bad("2, 99, 1, 12")).toThrow(/FOREIGN KEY/);
    expect(() => bad("2, 1, 99, 12")).toThrow(/FOREIGN KEY/);
    expect(() => bad("2, 1, 1, 99")).toThrow(/FOREIGN KEY/);
  });
});

// ---- 0006_agent_settings ----

/** M3 发布时的库（user_version 4）：m2Db 升到 4，项目经理 1 的模型是 opus，派过一个 Worker，有一条性格设定修改。 */
function m3Db(): Db {
  const db = m2Db();
  migrate(db, migrationsUpTo(4));
  db.exec("UPDATE pms SET default_model = 'opus' WHERE id = 1; UPDATE agent_sessions SET model = 'opus' WHERE id = 1;");
  insertWorker(db, { model: "haiku" });
  return db;
}

describe("0006_agent_settings：从 M3 的库升级", () => {
  it("只加列：老数据一个字不变；厂商是 claude，思考程度是默认（NULL）", () => {
    const db = m3Db();
    const tables = ["pms", "agent_sessions", "workers", "persona_changes"];
    const dump = Object.fromEntries(tables.map((t) => [t, db.all<Record<string, unknown>>(`SELECT * FROM ${t} ORDER BY rowid`)]));
    expect(migrate(db, migrationsDir)).toMatchObject({ from: 4, to: LATEST_VERSION });
    expect(db.all("SELECT * FROM pms ORDER BY id")).toEqual(
      withoutDroppedColumns("pms", dump.pms!).map((r) => ({ ...r, vendor: "claude", effort: null })),
    );
    // token_usage 是 0007 加的，这里只看 0006 的变化
    expect(db.all("SELECT * FROM agent_sessions ORDER BY id").map(({ token_usage: _, ...r }: Record<string, unknown>) => r)).toEqual(
      dump.agent_sessions!.map((r) => ({ ...r, effort: null })),
    );
    expect(rowsInOldShape(db, "workers", dump.workers!.map((r) => ({ ...r, effort: null })))).toEqual(dump.workers!.map((r) => ({ ...r, effort: null })));
    // 老的修改记录：前后都是项目经理现在的值
    expect(db.all("SELECT * FROM persona_changes ORDER BY id")).toEqual(
      withoutDroppedColumns("persona_changes", dump.persona_changes!).map((r) => ({
        ...r,
        vendor_before: "claude",
        vendor_after: "claude",
        model_before: r.pm_id === 1 ? "opus" : null,
        model_after: r.pm_id === 1 ? "opus" : null,
        effort_before: null,
        effort_after: null,
      })),
    );
    expect(db.all("PRAGMA foreign_key_check")).toEqual([]);
  });

  it("升级后账本：资料页是 Claude Code、原来的模型、默认思考程度；Worker 记录的思考程度是默认", () => {
    const db = m3Db();
    migrate(db, migrationsDir);
    const root = mkdtempSync(join(tmpdir(), "agent-hub-m6-ledger-"));
    extraDirs.push(root);
    const ledger = createLedger(db, { pmHomeRoot: join(root, "pm-home"), resolveFolder: (p) => p });
    expect(ledger.getPersona(1)).toMatchObject({ vendor: "claude", model: "opus", effort: null });
    expect(ledger.snapshot().pms.find((p) => p.id === 1)).toMatchObject({ vendor: "claude", defaultModel: "opus", effort: null });
    expect(ledger.getPersona(1).changes[0]).toMatchObject({ modelBefore: "opus", modelAfter: "opus", effortBefore: null, effortAfter: null });
    expect(ledger.hubCall(1, "worker.list", {}).data.workers[0]).toMatchObject({ model: "haiku", effort: null });
  });
});

// ---- 0008_schedules ----

describe("0008_schedules：从 0007 的库升级", () => {
  it("只加一张空的 schedules 表：老数据一行不少、一个字不变，user_version 升到 8", () => {
    const db = m3Db();
    migrate(db, migrationsUpTo(7));
    const tables = db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name");
    const dump = Object.fromEntries(tables.map(({ name }) => [name, db.all<Record<string, unknown>>(`SELECT * FROM ${name} ORDER BY rowid`)]));
    expect(userVersion(db)).toBe(7);
    expect(migrate(db, migrationsUpTo(8))).toMatchObject({ from: 7, to: 8 });
    for (const { name } of tables) {
      const expected = withoutDroppedColumns(name, dump[name]!);
      expect(rowsInOldShape(db, name, expected)).toEqual(expected);
    }
    expect(db.all("SELECT * FROM schedules")).toEqual([]);
    expect(db.all("PRAGMA foreign_key_check")).toEqual([]);
  });

  it("频率和字段对不上、状态不是三种之一、不是真的项目经理都被拒", () => {
    const db = m3Db();
    migrate(db, migrationsUpTo(8));
    const insert = (cols: string, values: string) => () =>
      db.exec(`INSERT INTO schedules (pm_id, name, kind, ${cols}, prompt, next_run_at, created_at, updated_at) VALUES (1, 'x', ${values}, 'p', 0, 0, 0)`);
    expect(insert("at_time", "'daily', '09:00'")).not.toThrow();
    expect(insert("every_minutes", "'interval', 30")).not.toThrow();
    expect(insert("every_minutes", "'daily', 30")).toThrow(/CHECK/);
    expect(insert("at_time", "'interval', '09:00'")).toThrow(/CHECK/);
    expect(insert("at_time", "'weekly', '09:00'")).toThrow(/CHECK/);
    expect(() => db.exec("UPDATE schedules SET last_status = 'ok' WHERE id = 1")).toThrow(/CHECK/);
    expect(() => db.exec("UPDATE schedules SET pm_id = 99 WHERE id = 1")).toThrow(/FOREIGN KEY/);
  });
});

describe("迁移器：迁移期间关外键，提交前检查", () => {
  it("迁移留下悬空引用就整个回滚，user_version 不变，外键检查恢复", () => {
    // Use an uncached scratch copy because this test mutates the directory with 0002_bad.sql.
    const badMigrations = mkdtempSync(join(tmpdir(), "agent-hub-m1-bad-"));
    extraDirs.push(badMigrations);
    copyFileSync(join(migrationsDir, "0001_init.sql"), join(badMigrations, "0001_init.sql"));
    writeMigration(badMigrations, "0002_bad.sql", "INSERT INTO conversations (kind, pm_id, title, created_at) VALUES ('pm', 42, 'x', 0);");
    const db = open();
    // 报错里带出是哪些行
    expect(() => migrate(db, badMigrations)).toThrow(/0002_bad\.sql.*foreign key.*conversations rowid 1 → pms/i);
    expect(userVersion(db)).toBe(1);
    expect(db.get("SELECT count(*) AS n FROM conversations")).toEqual({ n: 0 });
    expect(db.get<{ foreign_keys: number }>("PRAGMA foreign_keys")?.foreign_keys).toBe(1);
  });
});

describe("迁移器：不能在外层事务里调", () => {
  it("在事务里调直接报一句看得懂的错，什么也不改", () => {
    const db = open();
    migrate(db, m1MigrationsDir());
    expect(() => db.transaction(() => migrate(db, migrationsDir))).toThrow(/inside a transaction/);
    expect(userVersion(db)).toBe(1);
  });
});

// ---- 0005_project_setup ----

describe("0005_project_setup：从 M3 的库升级（老项目没有准备命令这一列）", () => {
  /** M3 发布时的库（user_version 4）：m2Db 升到 4，再派一个 Worker。 */
  function m3Db(): Db {
    const db = m2Db();
    migrate(db, migrationsUpTo(4));
    insertWorker(db);
    return db;
  }

  it("28 user_version 升到 5，老数据一行不少、一个字不变；projects 多一列 setup_command，老项目是 NULL", () => {
    const db = m3Db();
    const before = rowCounts(db);
    const dump = Object.fromEntries(tableNames(db).map((t) => [t, db.all(`SELECT * FROM ${t} ORDER BY rowid`)]));

    const upTo5 = migrationsUpTo(5);
    expect(migrate(db, upTo5, { now: () => Date.UTC(2026, 10, 4, 9, 0, 0) })).toMatchObject({ from: 4, to: 5, applied: [5] });

    expect(userVersion(db)).toBe(5);
    expect(rowCounts(db)).toEqual(before);
    for (const [table, rows] of Object.entries(dump)) {
      const now = db.all<Record<string, unknown>>(`SELECT * FROM ${table} ORDER BY rowid`);
      if (table !== "projects") {
        expect(now).toEqual(rows);
        continue;
      }
      expect(now).toEqual((rows as Record<string, unknown>[]).map((r) => ({ ...r, setup_command: null })));
    }
    expect(db.all("PRAGMA foreign_key_check")).toEqual([]);
    expect(db.get("PRAGMA integrity_check")).toEqual({ integrity_check: "ok" });
    expect(readdirSync(dir!).filter((f) => f.startsWith("hub.sqlite.bak-4-"))).toEqual(["hub.sqlite.bak-4-20261104T090000Z"]);
    expect(migrate(db, upTo5)).toEqual({ from: 5, to: 5, applied: [] });
  });

  it("28b 升级后账本照常读老项目：准备命令当作没配", () => {
    const db = m3Db();
    migrate(db, migrationsDir);
    const ledger = createLedger(db, { pmHomeRoot: join(dir!, "pm-home"), resolveFolder: (p) => p });
    expect(ledger.getWorktreeTask(1)).toMatchObject({ workerId: 1, setupCommand: null });
  });
});

describe("0007_token_usage：从 M3 的库升级（老会话没有用量，读出来是全 0）", () => {
  it("只加 token_usage 一列：老数据一个字不变，新列是 NULL", () => {
    const db = m3Db();
    migrate(db, migrationsUpTo(6));
    const dump = db.all<Record<string, unknown>>("SELECT * FROM agent_sessions ORDER BY id");
    expect(migrate(db, migrationsDir)).toMatchObject({ from: 6, to: LATEST_VERSION });
    expect(db.all("SELECT * FROM agent_sessions ORDER BY id")).toEqual(dump.map((r) => ({ ...r, token_usage: null })));
    expect(createSessionStore(db).get(1)!.usage).toEqual({ input: 0, cacheRead: 0, cacheWrite: 0, output: 0, context: 0 });
  });
});

describe("升级前的备份只留最近 MAX_DB_BACKUPS 份", () => {
  /** 一版一版升级，每版一个时间；返回每次升级后目录里剩下的备份文件名。 */
  function upgradeStepwise(versions: number[]): string[][] {
    const db = open();
    migrate(db, m1MigrationsDir());
    const left: string[][] = [];
    versions.forEach((v, i) => {
      migrate(db, migrationsUpTo(v), { now: () => Date.UTC(2026, 10, 3, 9, i, 0) });
      left.push(readdirSync(dir!).filter((f) => f.includes(".bak-")).sort());
    });
    return left;
  }

  it("只有 1 份时不删；到 2 份还不删；第 3 份写好以后删掉最旧的", () => {
    const left = upgradeStepwise([2, 3, 4]);
    expect(left[0]).toEqual(["hub.sqlite.bak-1-20261103T090000Z"]);
    expect(left[1]).toEqual(["hub.sqlite.bak-1-20261103T090000Z", "hub.sqlite.bak-2-20261103T090100Z"]);
    expect(left[2]).toEqual(["hub.sqlite.bak-2-20261103T090100Z", "hub.sqlite.bak-3-20261103T090200Z"]);
  });

  it("再升级一版还是只留最近 2 份，不认识的文件不动", () => {
    const db = open();
    migrate(db, m1MigrationsDir());
    writeFileSync(join(dir!, "hub.sqlite.bak-notes"), "x");
    for (const [i, v] of [2, 3, 4, 5].entries()) migrate(db, migrationsUpTo(v), { now: () => Date.UTC(2026, 10, 3, 9, i, 0) });
    expect(readdirSync(dir!).filter((f) => f.includes(".bak-")).sort()).toEqual([
      "hub.sqlite.bak-3-20261103T090200Z",
      "hub.sqlite.bak-4-20261103T090300Z",
      "hub.sqlite.bak-notes",
    ]);
  });
});

// ---- 0011_message_cancelled ----

describe("0011_message_cancelled：从 0010 的库升级", () => {
  it("消息表重建：老数据一行不少、一个字不变，索引还在，编号接着原来的往后排；状态能写 cancelled，别的值照样被拒", () => {
    const db = m3Db();
    migrate(db, migrationsUpTo(10));
    // 删掉最后一条：AUTOINCREMENT 的计数比现有最大编号大，升级后不能被再用
    const maxId = db.get<{ id: number }>("SELECT max(id) AS id FROM messages")!.id;
    db.exec(`DELETE FROM messages WHERE id = ${maxId}`);
    const dump = db.all<Record<string, unknown>>("SELECT * FROM messages ORDER BY id");
    expect(dump.length).toBeGreaterThan(0);
    const seq = db.get<{ seq: number }>("SELECT seq FROM sqlite_sequence WHERE name = 'messages'")!.seq;
    expect(seq).toBe(maxId);

    expect(migrate(db, migrationsDir)).toMatchObject({ from: 10, to: LATEST_VERSION });
    expect(LATEST_VERSION).toBeGreaterThanOrEqual(11);
    expect(db.all("SELECT * FROM messages ORDER BY id")).toEqual(dump);
    // 0010 的步骤表不受影响
    expect(db.get("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'session_steps'")).toEqual({ n: 1 });
    expect(
      db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'messages' AND name NOT LIKE 'sqlite_%' ORDER BY name"),
    ).toEqual([
      { name: "messages_conversation" },
      { name: "messages_conversation_checklist" },
      { name: "messages_conversation_non_agent" },
      { name: "messages_in_flight" },
      { name: "messages_pm_tools" },
      { name: "messages_queued_session" },
      { name: "messages_session" },
      { name: "messages_unanswered_input" },
      { name: "messages_worker" },
      { name: "messages_worker_lines" },
      { name: "task_group_reports" },
    ]);
    expect(db.get("SELECT seq FROM sqlite_sequence WHERE name = 'messages'")).toEqual({ seq });
    expect(db.get("SELECT count(*) AS n FROM sqlite_sequence WHERE name = 'messages_new'")).toEqual({ n: 0 });

    const id = dump[0]!.id as number;
    expect(() => db.exec(`UPDATE messages SET status = 'cancelled' WHERE id = ${id}`)).not.toThrow();
    expect(() => db.exec(`UPDATE messages SET status = 'gone' WHERE id = ${id}`)).toThrow(/CHECK/);
    db.exec(
      `INSERT INTO messages (conversation_id, sender, kind, text, dedupe_key, created_at, updated_at) VALUES (${dump[0]!.conversation_id as number}, 'system', 'text', 'x', 'k-0011', 0, 0)`,
    );
    expect(db.get<{ id: number }>("SELECT id FROM messages WHERE dedupe_key = 'k-0011'")!.id).toBe(seq + 1);
    expect(db.all("PRAGMA foreign_key_check")).toEqual([]);
    expect(db.get("PRAGMA integrity_check")).toEqual({ integrity_check: "ok" });
  });
});

// ---- 0012_session_persona_revision ----

describe("0012_session_persona_revision：从 0011 的库升级", () => {
  it("只加一张空的 session_persona_seen 表，老数据一个字不变；再跑一遍也行；会话读出来 personaRevision 是 null，写了能读到", () => {
    const db = m3Db();
    migrate(db, migrationsUpTo(11));
    const tables = db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name");
    const dump = Object.fromEntries(tables.map(({ name }) => [name, db.all<Record<string, unknown>>(`SELECT * FROM ${name} ORDER BY rowid`)]));
    expect(migrate(db, migrationsDir)).toMatchObject({ from: 11, to: LATEST_VERSION });
    for (const { name } of tables) {
      if (name === "schedules") continue;
      const expected = withoutDroppedColumns(name, dump[name]!);
      expect(rowsInOldShape(db, name, expected)).toEqual(expected);
    }
    expect(db.all("SELECT * FROM session_persona_seen")).toEqual([]);
    db.exec("PRAGMA user_version = 11");
    expect(() => migrate(db, migrationsDir)).not.toThrow();
    const store = createSessionStore(db);
    const id = dump.agent_sessions![0]!.id as number;
    expect(store.get(id)!.personaRevision).toBeNull();
    expect(store.update(id, { personaRevision: 3 }).personaRevision).toBe(3);
    expect(store.update(id, { personaRevision: 5 }).personaRevision).toBe(5);
    expect(db.all("SELECT * FROM session_persona_seen")).toEqual([{ session_id: id, revision: 5 }]);
    expect(db.all("PRAGMA foreign_key_check")).toEqual([]);
  });
});

// ---- 0013_handovers ----

describe("0013_handovers：从 0012 的库升级", () => {
  /** 0012 的库升到最新，对话 1、项目经理会话 1 都在（m3Db 种的）。 */
  function m13Db(): Db {
    const db = m3Db();
    migrate(db, migrationsUpTo(12));
    migrate(db, migrationsDir);
    return db;
  }
  /** 再建一个对话（新项目经理的私聊：每个项目经理只能有一个），返回编号。 */
  const newConversation = (db: Db): number => {
    const pm = db.get<{ id: number }>("INSERT INTO pms (name, created_at) VALUES ('另一个' || (SELECT count(*) FROM pms), 0) RETURNING id")!.id;
    return db.get<{ id: number }>("INSERT INTO conversations (kind, pm_id, title, created_at) VALUES ('pm', ?, '另一个', 0) RETURNING id", pm)!.id;
  };
  const insert = (db: Db, status: string, over: Record<string, string | number | null> = {}): number => {
    const row: Record<string, string | number | null> = { conversation_id: 1, from_session_id: 1, auto: 1, status, created_at: 0, updated_at: 0, ...over };
    const cols = Object.keys(row);
    return db.get<{ id: number }>(`INSERT INTO handovers (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")}) RETURNING id`, ...Object.values(row))!.id;
  };

  it("只加一张空的 handovers 表，老数据一个字不变；再跑一遍也行", () => {
    const db = m3Db();
    migrate(db, migrationsUpTo(12));
    const tables = db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name");
    const dump = Object.fromEntries(tables.map(({ name }) => [name, db.all<Record<string, unknown>>(`SELECT * FROM ${name} ORDER BY rowid`)]));
    expect(migrate(db, migrationsDir)).toMatchObject({ from: 12, to: LATEST_VERSION });
    for (const { name } of tables) {
      if (name === "schedules") continue;
      const expected = withoutDroppedColumns(name, dump[name]!);
      expect(rowsInOldShape(db, name, expected)).toEqual(expected);
    }
    expect(db.all("SELECT * FROM handovers")).toEqual([]);
    expect(
      db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'handovers' AND name NOT LIKE 'sqlite_%' ORDER BY name"),
    ).toEqual([
      { name: "handovers_active" },
      { name: "handovers_conversation" },
      { name: "handovers_from_session" },
      { name: "handovers_to_session" },
      { name: "handovers_uncleaned" },
    ]);
    db.exec("PRAGMA user_version = 12");
    expect(() => migrate(db, migrationsDir)).not.toThrow();
    expect(db.all("PRAGMA foreign_key_check")).toEqual([]);
  });

  it("状态只能是 HANDOVER_STATUSES 里的；auto 只能是 0、1；办法不限制（会扩展）", () => {
    const db = m13Db();
    // 每个对话同时最多一行不在终态，所以一个状态一个对话：先把终态的都插进对话 1，不在终态的各占一个新对话
    for (const status of HANDOVER_STATUSES) {
      if (ACTIVE_HANDOVER_STATUSES.includes(status)) {
        const conv = newConversation(db);
        expect(() => insert(db, status, { conversation_id: conv })).not.toThrow();
      } else {
        expect(() => insert(db, status)).not.toThrow();
      }
    }
    expect(() => insert(db, "stopped")).toThrow(/CHECK/);
    expect(() => insert(db, "failed", { auto: 2 })).toThrow(/CHECK/);
    expect(() => insert(db, "failed", { method: "some-new-method" })).not.toThrow();
  });

  it("每个对话同时最多一行不在终态；终态的随便几行；别的对话不受影响", () => {
    const db = m13Db();
    insert(db, "failed");
    insert(db, "switched");
    insert(db, "abandoned");
    insert(db, "queued");
    for (const status of ACTIVE_HANDOVER_STATUSES) expect(() => insert(db, status)).toThrow(/UNIQUE/);
    expect(() => insert(db, "failed")).not.toThrow();
    const other = newConversation(db);
    expect(() => insert(db, "writing", { conversation_id: other })).not.toThrow();
    // 原来那一行进了终态，就能再登记新的一行
    db.exec("UPDATE handovers SET status = 'switched' WHERE conversation_id = 1 AND status = 'queued'");
    expect(() => insert(db, "queued")).not.toThrow();
  });

  it("新会话的厂商、模型、思考程度预留三列：默认 NULL（照抄旧会话），能写任意厂商名", () => {
    const db = m13Db();
    const id = insert(db, "queued");
    expect(db.get("SELECT to_vendor, to_model, to_effort FROM handovers WHERE id = ?", id)).toEqual({ to_vendor: null, to_model: null, to_effort: null });
    db.run("UPDATE handovers SET to_vendor = 'codex', to_model = NULL, to_effort = 'high' WHERE id = ?", id);
    expect(db.get("SELECT to_vendor, to_model, to_effort FROM handovers WHERE id = ?", id)).toEqual({ to_vendor: "codex", to_model: null, to_effort: "high" });
    expect(() => insert(db, "failed", { to_vendor: "some-new-vendor" })).not.toThrow();
  });

  it("外键：对话、会话都要在；to_session_id 可以空", () => {
    const db = m13Db();
    expect(() => insert(db, "queued", { conversation_id: 999 })).toThrow(/FOREIGN KEY/);
    expect(() => insert(db, "queued", { from_session_id: 999 })).toThrow(/FOREIGN KEY/);
    expect(() => insert(db, "switched", { to_session_id: 999 })).toThrow(/FOREIGN KEY/);
    expect(() => insert(db, "switched", { to_session_id: 1 })).not.toThrow();
    expect(() => insert(db, "queued", { to_session_id: null })).not.toThrow();
  });

  it("没清理的：只算有 fork_ref、没 cleaned_at 的行，走 handovers_uncleaned 索引", () => {
    const db = m13Db();
    insert(db, "failed", { fork_ref: '{"forker":"x","handle":{"forkId":"a"}}' });
    insert(db, "switched", { fork_ref: '{"forker":"x","handle":{"forkId":"b"}}', cleaned_at: 5 });
    insert(db, "abandoned");
    const sql = "SELECT id FROM handovers WHERE cleaned_at IS NULL AND fork_ref IS NOT NULL ORDER BY id";
    expect(db.all(sql)).toHaveLength(1);
    const plan = db.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`).map((r) => r.detail).join("\n");
    expect(plan).toContain("handovers_uncleaned");
  });
});

// ---- 0014_worker_background_waits ----

describe("0014_worker_background_waits：从 0013 的库升级", () => {
  it("只加一张空的 worker_background_waits 表，老数据一个字不变；再跑一遍也行；会话不在不让写", () => {
    const db = m3Db();
    migrate(db, migrationsUpTo(13));
    const tables = db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name");
    const dump = Object.fromEntries(tables.map(({ name }) => [name, db.all<Record<string, unknown>>(`SELECT * FROM ${name} ORDER BY rowid`)]));
    expect(migrate(db, migrationsUpTo(14))).toMatchObject({ from: 13, to: 14 });
    for (const { name } of tables) expect(rowsInOldShape(db, name, dump[name]!)).toEqual(dump[name]);
    expect(db.all("SELECT * FROM worker_background_waits")).toEqual([]);
    db.exec("PRAGMA user_version = 13");
    expect(() => migrate(db, migrationsUpTo(14))).not.toThrow();
    const id = dump.agent_sessions![0]!.id as number;
    db.run("INSERT INTO worker_background_waits (session_id, turn_start, background, created_at) VALUES (?, 7, 1, 0)", id);
    expect(db.all("SELECT * FROM worker_background_waits")).toEqual([{ session_id: id, turn_start: 7, background: 1, created_at: 0 }]);
    expect(() => db.run("INSERT INTO worker_background_waits (session_id, turn_start, background, created_at) VALUES (?, 7, 1, 0)", id + 1000)).toThrow(/FOREIGN KEY/);
    expect(db.all("PRAGMA foreign_key_check")).toEqual([]);
  });
});

// ---- 0015_browser_sessions ----

describe("0015_browser_sessions：从 0014 的库升级", () => {
  it("只加一张空的 browser_sessions 表，老数据一个字不变；再跑一遍也行；令牌哈希不能重复", () => {
    const db = m3Db();
    migrate(db, migrationsUpTo(14));
    const tables = db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name");
    const dump = Object.fromEntries(tables.map(({ name }) => [name, db.all<Record<string, unknown>>(`SELECT * FROM ${name} ORDER BY rowid`)]));
    expect(migrate(db, migrationsUpTo(15))).toMatchObject({ from: 14, to: 15 });
    for (const { name } of tables) expect(rowsInOldShape(db, name, dump[name]!)).toEqual(dump[name]);
    expect(db.all("SELECT * FROM browser_sessions")).toEqual([]);
    db.exec("PRAGMA user_version = 14");
    expect(() => migrate(db, migrationsUpTo(15))).not.toThrow();
    const insert = (id: string, hash: string) =>
      db.run("INSERT INTO browser_sessions (id, token_hash, user_agent, entry, created_at, last_seen_at) VALUES (?, ?, 'ua', '127.0.0.1:4317', 0, 0)", id, hash);
    insert("a", "h1");
    expect(() => insert("b", "h1")).toThrow(/UNIQUE/);
  });
});

// ---- 0020_conversation_purges ----

describe("0020_conversation_purges：从 0018 / 0019 的旧库升级", () => {
  it("从 0018 的旧库按顺序连跑 0019 + 0020，或从 0019 升到 0020：老数据一个字不变，messages_worker_lines 索引和空的 conversation_purges 表都建好；对话删掉时自动级联删；再跑一遍也行", () => {
    const db = m3Db();
    migrate(db, migrationsUpTo(18));
    expect(userVersion(db)).toBe(18);
    const tables = db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name");
    const dump = Object.fromEntries(tables.map(({ name }) => [name, db.all<Record<string, unknown>>(`SELECT * FROM ${name} ORDER BY rowid`)]));
    expect(migrate(db, migrationsUpTo(20))).toMatchObject({ from: 18, to: 20, applied: [19, 20] });
    for (const { name } of tables) expect(rowsInOldShape(db, name, dump[name]!)).toEqual(dump[name]);
    expect(
      db.get("SELECT count(*) AS n FROM sqlite_master WHERE type = 'index' AND tbl_name = 'messages' AND name = 'messages_worker_lines'"),
    ).toEqual({ n: 1 });
    expect(db.all("SELECT * FROM conversation_purges")).toEqual([]);
    db.exec("PRAGMA user_version = 18");
    expect(migrate(db, migrationsUpTo(20))).toMatchObject({ from: 18, to: 20, applied: [19, 20] });
    db.exec("PRAGMA user_version = 19");
    expect(migrate(db, migrationsUpTo(20))).toMatchObject({ from: 19, to: 20, applied: [20] });

    // 外键与 ON DELETE CASCADE：不存在的对话被拒，删掉对话时自动跟着清
    expect(() => db.run("INSERT INTO conversation_purges (conversation_id, purged_at) VALUES (99999, 100)")).toThrow(/FOREIGN KEY/);
    const convId = db.get<{ id: number }>("INSERT INTO conversations (kind, pm_id, project_id, title, created_at) VALUES ('worker', 1, 2, '临时', 0) RETURNING id")!.id;
    db.run("INSERT INTO conversation_purges (conversation_id, purged_at) VALUES (?, 123)", convId);
    expect(db.all("SELECT * FROM conversation_purges")).toEqual([{ conversation_id: convId, purged_at: 123 }]);
    db.run("DELETE FROM conversations WHERE id = ?", convId);
    expect(db.all("SELECT * FROM conversation_purges")).toEqual([]);
    expect(db.all("PRAGMA foreign_key_check")).toEqual([]);
  });
});

// ---- 0021_message_delivery_receipt ----

describe("0021_message_delivery_receipt：从 0020 的旧库升级", () => {
  it("只跑 0021；没碰过的表一个字不变", () => {
    const db = m3Db();
    migrate(db, migrationsUpTo(20));
    const before = db.all("SELECT * FROM conversations ORDER BY rowid");
    expect(migrate(db, migrationsUpTo(21))).toMatchObject({ from: 20, to: 21, applied: [21] });
    expect(db.all("SELECT * FROM conversations ORDER BY rowid")).toEqual(before);
    expect(db.all("PRAGMA foreign_key_check")).toEqual([]);
  });
});

// ---- 0022_rewind_index ----

describe("0022_rewind_index：从 0021 的旧库升级", () => {
  it("只跑 0022；建好 messages_conversation_non_agent 部分索引；老数据一个字不变；再跑一遍也行", () => {
    const db = m3Db();
    migrate(db, migrationsUpTo(21));
    const tables = db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name");
    const dump = Object.fromEntries(tables.map(({ name }) => [name, db.all<Record<string, unknown>>(`SELECT * FROM ${name} ORDER BY rowid`)]));
    expect(migrate(db, migrationsUpTo(22))).toMatchObject({ from: 21, to: 22, applied: [22] });
    for (const { name } of tables) expect(rowsInOldShape(db, name, dump[name]!)).toEqual(dump[name]);
    expect(
      db.get("SELECT count(*) AS n FROM sqlite_master WHERE type = 'index' AND tbl_name = 'messages' AND name = 'messages_conversation_non_agent'"),
    ).toEqual({ n: 1 });
    expect(db.all("PRAGMA foreign_key_check")).toEqual([]);
    db.exec("PRAGMA user_version = 21");
    expect(() => migrate(db, migrationsUpTo(22))).not.toThrow();
  });
});

// ---- 0023_router_and_task_graphs ----

describe("0023_router_and_task_graphs：从 0022 的旧库升级与幂等重跑", () => {
  it("升到 23（最新版本不低于 23）；零 ALTER TABLE、全部 STRICT + IF NOT EXISTS；建齐 6 张 Router 表与 3 张任务图表及部分索引", () => {
    const rawSql = readFileSync(join(migrationsDir, "0023_router_and_task_graphs.sql"), "utf8");
    const sql = rawSql.replace(/--[^\n]*/g, "");
    expect(sql).not.toMatch(/\bALTER\s+TABLE\b/i);
    for (const stmt of sql.match(/CREATE\s+TABLE\b/gi) ?? []) expect(stmt).toBeDefined();
    expect((sql.match(/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\b/gi) ?? []).length).toBe(9);
    expect((sql.match(/\bSTRICT\s*;/gi) ?? []).length).toBe(9);
    for (const raw of sql.match(/CREATE\s+INDEX\b[^\n]*/gi) ?? []) {
      expect(raw).toMatch(/CREATE\s+INDEX\s+IF\s+NOT\s+EXISTS\b/i);
    }

    const db = m3Db();
    migrate(db, migrationsUpTo(22));
    const beforeTables = tableNames(db);
    const dump = Object.fromEntries(beforeTables.map((name) => [name, db.all<Record<string, unknown>>(`SELECT * FROM ${name} ORDER BY rowid`)]));

    expect(migrate(db, migrationsUpTo(23))).toMatchObject({ from: 22, to: 23, applied: [23] });
    expect(LATEST_VERSION).toBeGreaterThanOrEqual(23);
    for (const name of beforeTables) expect(rowsInOldShape(db, name, dump[name]!)).toEqual(dump[name]);

    const expectedNewTables = [
      "router_audit_log",
      "router_commands",
      "router_items",
      "router_pm_notes",
      "router_settings",
      "router_worker_origins",
      "task_graph_edges",
      "task_graph_nodes",
      "task_graphs",
    ];
    for (const t of expectedNewTables) expect(tableNames(db)).toContain(t);
    expect(db.all("PRAGMA foreign_key_check")).toEqual([]);
  });

  it("重置 PRAGMA user_version = 8 重跑 migrate() 完全幂等且已有 Router / 任务图数据零丢失", () => {
    const db = m3Db();
    migrate(db, migrationsDir);
    db.run(
      `INSERT INTO router_items (pm_id, project_id, conversation_id, kind, status, question, context, options_json, created_at, updated_at)
       VALUES (1, 2, 1, 'decision', 'pending', '选 A 还是 B？', '背景', '["A","B"]', 100, 100)`,
    );
    db.run("INSERT INTO router_settings (id, vendor, model, effort, updated_at) VALUES (1, 'claude', 'claude-sonnet-4-6', 'medium', 100)");
    const graphId = Number(
      db.run(
        `INSERT INTO task_graphs (project_id, pm_id, conversation_id, title, status, created_at, updated_at)
         VALUES (2, 1, 1, '导出 CSV', 'active', 100, 100)`,
      ).lastInsertRowid,
    );
    // 0025 起节点表是 task_graph_steps（四个状态），重跑时 0023 重建的空 task_graph_nodes 会被 0025 删掉
    db.run(
      `INSERT INTO task_graph_steps (graph_id, node_key, title, status, waiting_for, sort_order, created_at, updated_at)
       VALUES (?, 'schema', '建表', 'waiting', 'pm', 0, 100, 100)`,
      graphId,
    );

    db.exec("PRAGMA user_version = 8");
    expect(() => migrate(db, migrationsDir)).not.toThrow();
    expect(userVersion(db)).toBe(LATEST_VERSION);
    expect(db.get<{ n: number }>("SELECT count(*) AS n FROM router_items")!.n).toBe(1);
    expect(db.get<{ n: number }>("SELECT count(*) AS n FROM task_graphs")!.n).toBe(1);
    expect(db.get("SELECT status, waiting_for FROM task_graph_steps")).toEqual({ status: "waiting", waiting_for: "pm" });
    expect(tableNames(db)).not.toContain("task_graph_nodes");
    expect(db.all("PRAGMA foreign_key_check")).toEqual([]);
  });

  it("STRICT 与 CHECK / 外键级联约束生效，核心查询命中部分索引", () => {
    const db = m3Db();
    migrate(db, migrationsDir);

    // router_settings 单例约束 id = 1
    expect(() => db.run("INSERT INTO router_settings (id, updated_at) VALUES (2, 10)")).toThrow(/CHECK/);
    // router_items kind 与 status 组合约束
    expect(() =>
      db.run(
        `INSERT INTO router_items (pm_id, conversation_id, kind, status, created_at, updated_at)
         VALUES (1, 1, 'decision', 'unread', 10, 10)`,
      ),
    ).toThrow(/CHECK/);
    expect(() =>
      db.run(
        `INSERT INTO router_items (pm_id, conversation_id, kind, status, created_at, updated_at)
         VALUES (1, 1, 'report', 'pending', 10, 10)`,
      ),
    ).toThrow(/CHECK/);

    // task_graph_edges 禁止自环，且删图级联删除节点与边
    const gid = Number(
      db.run(
        `INSERT INTO task_graphs (project_id, pm_id, conversation_id, title, status, created_at, updated_at)
         VALUES (2, 1, 1, '测试图', 'active', 10, 10)`,
      ).lastInsertRowid,
    );
    db.run(
      `INSERT INTO task_graph_steps (graph_id, node_key, title, status, waiting_for, created_at, updated_at)
       VALUES (?, 'n1', '节点1', 'waiting', 'pm', 10, 10), (?, 'n2', '节点2', 'waiting', 'user', 10, 10)`,
      gid,
      gid,
    );
    expect(() => db.run("INSERT INTO task_graph_edges (graph_id, from_key, to_key) VALUES (?, 'n1', 'n1')", gid)).toThrow(/CHECK/);
    db.run("INSERT INTO task_graph_edges (graph_id, from_key, to_key) VALUES (?, 'n1', 'n2')", gid);

    // EXPLAIN QUERY PLAN 验证部分索引命中
    const planActiveItems = db
      .all<{ detail: string }>(
        "EXPLAIN QUERY PLAN SELECT * FROM router_items WHERE status IN ('pending', 'unread') ORDER BY created_at DESC, id DESC LIMIT 50",
      )
      .map((r) => r.detail)
      .join(" | ");
    expect(planActiveItems).toContain("router_items_active");

    const planPmPending = db
      .all<{ detail: string }>(
        "EXPLAIN QUERY PLAN SELECT count(*) FROM router_items WHERE pm_id = 1 AND kind = 'decision' AND status = 'pending'",
      )
      .map((r) => r.detail)
      .join(" | ");
    expect(planPmPending).toContain("router_items_pm_pending");

    const planActiveGraphs = db
      .all<{ detail: string }>(
        "EXPLAIN QUERY PLAN SELECT * FROM task_graphs WHERE project_id = 2 AND status = 'active' ORDER BY updated_at DESC",
      )
      .map((r) => r.detail)
      .join(" | ");
    expect(planActiveGraphs).toContain("idx_task_graphs_active");

    const planHistoryGraphs = db
      .all<{ detail: string }>(
        "EXPLAIN QUERY PLAN SELECT * FROM task_graphs WHERE project_id = 2 AND status != 'active' AND id < 999 ORDER BY id DESC LIMIT 20",
      )
      .map((r) => r.detail)
      .join(" | ");
    expect(planHistoryGraphs).toContain("idx_task_graphs_project_history");

    // 删图级联清理节点与边
    db.run("DELETE FROM task_graphs WHERE id = ?", gid);
    expect(db.get<{ n: number }>("SELECT count(*) AS n FROM task_graph_steps WHERE graph_id = ?", gid)!.n).toBe(0);
    expect(db.get<{ n: number }>("SELECT count(*) AS n FROM task_graph_edges WHERE graph_id = ?", gid)!.n).toBe(0);
    expect(db.all("PRAGMA foreign_key_check")).toEqual([]);
  });
});

describe("0023 关联记录删除安全", () => {
  it.each(["workers", "messages", "agent_sessions"])("删除 %s 后引用正确置空或级联，外键检查通过", (table) => {
    const db = m3Db();
    // 0032 删了 router_pm_notes：停在 0031 看 0023 的外键
    migrate(db, migrationsUpTo(31));
    db.run("INSERT INTO messages (id, conversation_id, sender, kind, text, dedupe_key, created_at, updated_at) VALUES (900, 1, 'agent', 'text', 'ask', 'fk-ask', 0, 0)");
    db.run("INSERT INTO router_items (pm_id, project_id, conversation_id, session_id, kind, status, ask_message_id, created_at, updated_at) VALUES (1, 2, 1, 10, 'decision', 'pending', 900, 0, 0)");
    db.run("INSERT INTO router_pm_notes (pm_id, text, session_id, updated_at) VALUES (1, 'note', 10, 0)");
    db.run("INSERT INTO router_worker_origins (worker_id, source_kind, source_id, pm_message_id, created_at) VALUES (1, 'router_resolve', 1, 900, 0)");
    db.run("INSERT INTO task_graphs (id, project_id, pm_id, conversation_id, title, status, origin_msg_id, created_at, updated_at) VALUES (900, 2, 1, 1, 'graph', 'active', 900, 0, 0)");
    db.run("INSERT INTO task_graph_steps (graph_id, node_key, title, status, active_worker_id, gate_ask_message_id, created_at, updated_at) VALUES (900, 'n', 'node', 'running', 1, 900, 0, 0)");
    db.run("INSERT INTO task_graph_edges (graph_id, from_key, to_key) VALUES (900, 'n', 'next')");
    const targetIds: Record<string, number> = { workers: 1, messages: 900, agent_sessions: 10 };
    expect(() => db.run(`DELETE FROM ${table} WHERE id = ?`, targetIds[table]!)).not.toThrow();
    expect(db.all("PRAGMA foreign_key_check")).toEqual([]);
    if (table === "workers") {
      expect(db.get("SELECT active_worker_id FROM task_graph_steps WHERE graph_id = 900")).toEqual({ active_worker_id: null });
      expect(db.all("SELECT * FROM router_worker_origins")).toEqual([]);
    }
    if (table === "messages") {
      expect(db.get("SELECT gate_ask_message_id FROM task_graph_steps WHERE graph_id = 900")).toEqual({ gate_ask_message_id: null });
      expect(db.get("SELECT ask_message_id FROM router_items")).toEqual({ ask_message_id: null });
      expect(db.get("SELECT origin_msg_id FROM task_graphs WHERE id = 900")).toEqual({ origin_msg_id: null });
      expect(db.all("SELECT * FROM router_worker_origins")).toEqual([]);
    }
    if (table === "agent_sessions") {
      expect(db.get("SELECT session_id FROM router_items")).toEqual({ session_id: null });
      expect(db.get("SELECT session_id FROM router_pm_notes")).toEqual({ session_id: null });
    }
  });
});

// ---- 0024_worker_turn_timeout ----

describe("0024_worker_turn_timeout：Worker 单轮超时计时落盘、按 worktree 目录找共用的 Worker", () => {
  it("从 0023 升级：零 ALTER TABLE、可重复执行；只多一张 STRICT 的 worker_turn_timeouts 和一个部分索引，老数据一行不少", () => {
    const sql = readFileSync(join(migrationsDir, "0024_worker_turn_timeout.sql"), "utf8").replace(/--[^\n]*/g, "");
    expect(sql).not.toMatch(/\bALTER\s+TABLE\b/i);
    expect(sql).toMatch(/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+worker_turn_timeouts\b/i);
    expect(sql).toMatch(/\)\s*STRICT\s*;/i);
    for (const raw of sql.match(/CREATE\s+INDEX\b[^\n]*/gi) ?? []) expect(raw).toMatch(/CREATE\s+INDEX\s+IF\s+NOT\s+EXISTS\b/i);

    const db = m3Db();
    migrate(db, migrationsUpTo(23));
    const beforeTables = tableNames(db);
    const dump = Object.fromEntries(beforeTables.map((name) => [name, db.all<Record<string, unknown>>(`SELECT * FROM ${name} ORDER BY rowid`)]));
    expect(migrate(db, migrationsUpTo(24))).toMatchObject({ from: 23, to: 24, applied: [24] });
    for (const name of beforeTables) expect(rowsInOldShape(db, name, dump[name]!)).toEqual(dump[name]);
    expect(tableNames(db)).toEqual([...beforeTables, "worker_turn_timeouts"].sort());

    // 重跑幂等
    db.exec("PRAGMA user_version = 8");
    expect(() => migrate(db, migrationsDir)).not.toThrow();
    expect(userVersion(db)).toBe(LATEST_VERSION);
  });

  it("约束：notified 只能 0/1，Worker 删了它的计时跟着删；按 worktree_path 查走索引", () => {
    const db = m3Db();
    migrate(db, migrationsDir);
    const workerId = db.get<{ id: number }>("SELECT id FROM workers ORDER BY id LIMIT 1")!.id;
    db.run("INSERT INTO worker_turn_timeouts (worker_id, max_time_ms, deadline_at) VALUES (?, 60000, 1000)", workerId);
    expect(db.get("SELECT notified FROM worker_turn_timeouts WHERE worker_id = ?", workerId)).toEqual({ notified: 0 });
    expect(() => db.run("UPDATE worker_turn_timeouts SET notified = 2 WHERE worker_id = ?", workerId)).toThrow(/CHECK/);
    expect(() => db.run("INSERT INTO worker_turn_timeouts (worker_id, max_time_ms, deadline_at) VALUES (999999, 1, 1)")).toThrow(/FOREIGN KEY/);
    const plan = db.all<{ detail: string }>("EXPLAIN QUERY PLAN SELECT id FROM workers WHERE worktree_path = ?", "/x").map((r) => r.detail).join("\n");
    expect(plan).toContain("workers_worktree_path");
  });
});

// ---- 0025_task_graph_steps ----

describe("0025_task_graph_steps：步骤状态 7 个变 4 个、节点类型 2 种变 1 种（docs/orchestration-simplify-design.md 第 3.4 节）", () => {
  /** 第 3.4 节逐行映射（含 gate + ready 未填问题 vs 已填问题，以及 piece + waiting_user）。 */
  const ROWS: ReadonlyArray<
    readonly [kind: string, oldStatus: string, status: string, waitingFor: string | null, skipped: 0 | 1, hasQuestion: boolean]
  > = [
    ["piece", "pending", "pending", null, 0, false],
    ["gate", "pending", "pending", null, 0, true],
    ["piece", "ready", "waiting", "pm", 0, false],
    ["piece", "running", "running", null, 0, false],
    ["piece", "attention", "waiting", "pm", 0, false],
    ["gate", "ready", "waiting", "pm", 0, false],
    ["gate", "ready", "waiting", "pm", 0, true],
    ["gate", "waiting_user", "waiting", "user", 0, true],
    ["piece", "done", "done", null, 0, false],
    ["gate", "done", "done", null, 0, true],
    ["piece", "skipped", "done", null, 1, false],
    ["gate", "skipped", "done", null, 1, true],
    ["piece", "waiting_user", "waiting", "user", 0, false],
  ];

  /** 0024 的库里建一张活跃图，每行一个旧节点（带全部 gate_* 列、定案、经手 Worker），返回图编号。 */
  function seedOldGraph(db: Db): number {
    const workerId = db.get<{ id: number }>("SELECT id FROM workers ORDER BY id LIMIT 1")!.id;
    db.run("INSERT INTO messages (id, conversation_id, sender, kind, text, dedupe_key, created_at, updated_at) VALUES (950, 1, 'agent', 'text', '卡', 'k-0025-ask', 0, 0)");
    const gid = Number(
      db.run(
        "INSERT INTO task_graphs (project_id, pm_id, conversation_id, title, status, created_at, updated_at) VALUES (2, 1, 1, '编排简化实现', 'active', 100, 100)",
      ).lastInsertRowid,
    );
    ROWS.forEach(([kind, status, _st, _wf, _sk, hasQuestion], i) => {
      db.run(
        `INSERT INTO task_graph_nodes (graph_id, node_key, title, kind, status, sort_order, active_worker_id, worker_ids_json, artifact_json,
           gate_question, gate_options_json, gate_summary_md, gate_recommended, gate_ask_message_id, decision_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        gid,
        `n${i}`,
        `${kind} ${status}`,
        kind,
        status,
        i,
        status === "running" || status === "attention" ? workerId : null,
        status === "pending" ? "[]" : JSON.stringify([workerId]),
        status === "done" ? JSON.stringify({ summary: `第 ${i} 步`, prUrl: "https://example.test/pr/1" }) : null,
        hasQuestion ? `问题 ${i}` : null,
        hasQuestion ? '["A","B"]' : null,
        hasQuestion ? "背景" : null,
        hasQuestion ? "A" : null,
        status === "waiting_user" && kind === "gate" ? 950 : null,
        status === "done" && kind === "gate" ? JSON.stringify({ choice: "A", note: null, decidedBy: "user", decidedAt: 5 }) : null,
        10 + i,
        20 + i,
      );
    });
    return gid;
  }

  it("从 0024 升级：第 3.4 节逐行映射；编号、经手 Worker、结果、拍板卡的 6 列原样保留；kind 列和旧表删掉；索引按等用户重建", () => {
    const db = m3Db();
    migrate(db, migrationsUpTo(24));
    const gid = seedOldGraph(db);
    // 额外插入已完成（completed）与已取消（cancelled）的旧图，验证历史图零丢数且 completed_at 原样保留
    const completedGid = Number(
      db.run(
        "INSERT INTO task_graphs (project_id, pm_id, conversation_id, title, status, created_at, updated_at, completed_at) VALUES (2, 1, 1, '已完结旧图', 'completed', 50, 80, 80)",
      ).lastInsertRowid,
    );
    const cancelledGid = Number(
      db.run(
        "INSERT INTO task_graphs (project_id, pm_id, conversation_id, title, status, created_at, updated_at, completed_at) VALUES (2, 1, 1, '已取消旧图', 'cancelled', 60, 90, 90)",
      ).lastInsertRowid,
    );
    db.run(
      `INSERT INTO task_graph_nodes (graph_id, node_key, title, kind, status, created_at, updated_at)
       VALUES (?, 'c1', '已完成步', 'piece', 'done', 50, 80),
              (?, 'c2', '已跳过门禁', 'gate', 'skipped', 50, 80),
              (?, 'x1', '取消前就绪', 'piece', 'ready', 60, 90)`,
      completedGid,
      completedGid,
      cancelledGid,
    );

    const before = db.all<Record<string, unknown>>("SELECT * FROM task_graph_nodes ORDER BY id");
    const otherTables = tableNames(db).filter((t) => t !== "task_graph_nodes");
    const dump = Object.fromEntries(otherTables.map((name) => [name, db.all<Record<string, unknown>>(`SELECT * FROM ${name} ORDER BY rowid`)]));

    expect(migrate(db, migrationsUpTo(25))).toMatchObject({ from: 24, to: 25, applied: [25] });
    expect(db.get("PRAGMA foreign_keys")).toEqual({ foreign_keys: 1 });
    // 别的表一行不动
    for (const name of otherTables) expect(rowsInOldShape(db, name, dump[name]!)).toEqual(dump[name]);
    expect(tableNames(db)).not.toContain("task_graph_nodes");
    expect(tableNames(db)).toContain("task_graph_steps");
    expect(db.all<{ name: string }>("PRAGMA table_info(task_graph_steps)").map((c) => c.name)).not.toContain("kind");
    // 全库没有任何残留引用指向已删除的 task_graph_nodes
    const schemaSql = db.all<{ sql: string | null }>("SELECT sql FROM sqlite_master WHERE sql IS NOT NULL").map((r) => r.sql!).join("\n");
    expect(schemaSql).not.toContain("task_graph_nodes");

    const after = db.all<Record<string, unknown>>("SELECT * FROM task_graph_steps ORDER BY id");
    expect(after).toHaveLength(ROWS.length + 3);
    ROWS.forEach(([kind, oldStatus, status, waitingFor, skipped, hasQuestion], i) => {
      const { kind: _k, status: _s, ...kept } = before[i]!;
      expect(after[i], `${kind} ${oldStatus} q=${hasQuestion}`).toEqual({ ...kept, status, waiting_for: waitingFor, skipped });
      expect(after[i]!.gate_question !== null).toBe(hasQuestion);
      // 网页读入旧数据用的是同一张表
      expect(taskNodeStateFromLegacy(oldStatus)).toEqual({ status, waitingFor, skipped: skipped === 1 });
    });
    expect(after.slice(0, ROWS.length).every((r) => r.graph_id === gid)).toBe(true);
    expect(db.all("SELECT node_key, status, waiting_for, skipped FROM task_graph_steps WHERE graph_id IN (?, ?) ORDER BY id", completedGid, cancelledGid)).toEqual([
      { node_key: "c1", status: "done", waiting_for: null, skipped: 0 },
      { node_key: "c2", status: "done", waiting_for: null, skipped: 1 },
      { node_key: "x1", status: "waiting", waiting_for: "pm", skipped: 0 },
    ]);
    expect(db.all("SELECT id, status, completed_at FROM task_graphs WHERE id IN (?, ?) ORDER BY id", completedGid, cancelledGid)).toEqual([
      { id: completedGid, status: "completed", completed_at: 80 },
      { id: cancelledGid, status: "cancelled", completed_at: 90 },
    ]);

    // 开启 PRAGMA foreign_keys = ON 下实测 task_graph_edges / task_graph_steps / workers / messages 全套增删改不抛外键错
    db.run("INSERT INTO task_graph_edges (graph_id, from_key, to_key) VALUES (?, 'n0', 'n1')", gid);
    db.run("UPDATE task_graph_edges SET to_key = 'n2' WHERE graph_id = ? AND from_key = 'n0'", gid);
    db.run("DELETE FROM task_graph_edges WHERE graph_id = ? AND from_key = 'n0'", gid);
    db.run("DELETE FROM messages WHERE id = 950");
    expect(db.get("SELECT gate_ask_message_id FROM task_graph_steps WHERE graph_id = ? AND node_key = 'n7'", gid)).toEqual({ gate_ask_message_id: null });
    db.run("DELETE FROM task_graphs WHERE id = ?", cancelledGid);
    expect(db.get<{ n: number }>("SELECT count(*) AS n FROM task_graph_steps WHERE graph_id = ?", cancelledGid)!.n).toBe(0);

    // 旧索引随表删掉；新索引：按 Worker 找步骤、按“等用户”找待拍板（原来按 kind = 'gate' AND status = 'waiting_user'）
    const indexes = db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_task_graph_%' ORDER BY name").map((r) => r.name);
    expect(indexes).not.toContain("idx_task_graph_nodes_waiting_gate");
    expect(indexes).toEqual(expect.arrayContaining(["idx_task_graph_steps_waiting_user", "idx_task_graph_steps_worker"]));
    const plan = db
      .all<{ detail: string }>("EXPLAIN QUERY PLAN SELECT count(*) FROM task_graph_steps WHERE graph_id = 1 AND status = 'waiting' AND waiting_for = 'user'")
      .map((r) => r.detail)
      .join(" | ");
    expect(plan).toContain("idx_task_graph_steps_waiting_user");
    expect(db.all("PRAGMA foreign_key_check")).toEqual([]);
  });

  it("新表的约束：只认四个状态；等谁只在等人时有、跳过只在完了时有", () => {
    const db = m3Db();
    migrate(db, migrationsDir);
    db.run("INSERT INTO task_graphs (id, project_id, pm_id, conversation_id, title, status, created_at, updated_at) VALUES (7, 2, 1, 1, 'g', 'active', 0, 0)");
    const insert = (key: string, status: string, waitingFor: string | null, skipped: number) =>
      db.run(
        "INSERT INTO task_graph_steps (graph_id, node_key, title, status, waiting_for, skipped, created_at, updated_at) VALUES (7, ?, ?, ?, ?, ?, 0, 0)",
        key,
        key,
        status,
        waitingFor,
        skipped,
      );
    for (const old of ["ready", "attention", "waiting_user", "skipped"]) expect(() => insert(`old-${old}`, old, null, 0)).toThrow(/CHECK/);
    expect(() => insert("w-none", "waiting", null, 0)).toThrow(/CHECK/);
    expect(() => insert("w-bad", "waiting", "router", 0)).toThrow(/CHECK/);
    expect(() => insert("r-wf", "running", "pm", 0)).toThrow(/CHECK/);
    expect(() => insert("p-skip", "pending", null, 1)).toThrow(/CHECK/);
    insert("ok-wait", "waiting", "user", 0);
    insert("ok-skip", "done", null, 1);
    expect(db.get<{ n: number }>("SELECT count(*) AS n FROM task_graph_steps WHERE graph_id = 7")!.n).toBe(2);
  });

  it("可重复执行：已是新结构时退回 user_version = 8 重跑全部迁移，不报错、不丢数据（0023 重建的空旧表被删掉），编号接着旧表往下发", () => {
    const db = m3Db();
    migrate(db, migrationsUpTo(24));
    const gid = seedOldGraph(db);
    // 旧表删过编号更大的行：计数比现存最大编号大，迁移后新步骤不能复用这些编号
    db.run("INSERT INTO task_graph_nodes (id, graph_id, node_key, title, kind, status, created_at, updated_at) VALUES (500, ?, 'gone', 'gone', 'piece', 'pending', 0, 0)", gid);
    db.run("DELETE FROM task_graph_nodes WHERE id = 500");
    migrate(db, migrationsDir);
    const upgraded = db.all<Record<string, unknown>>("SELECT * FROM task_graph_steps ORDER BY id");
    expect(db.get("SELECT seq FROM sqlite_sequence WHERE name = 'task_graph_steps'")).toEqual({ seq: 500 });

    // 分别覆盖从 user_version = 8（经过 0023）与 user_version = 24（仅单独重跑 0025）两种回退重跑路径
    for (const rewindTo of [8, 24, 8]) {
      db.exec(`PRAGMA user_version = ${rewindTo}`);
      expect(() => migrate(db, migrationsDir)).not.toThrow();
      expect(userVersion(db)).toBe(LATEST_VERSION);
      expect(db.all("SELECT * FROM task_graph_steps ORDER BY id")).toEqual(upgraded);
      expect(tableNames(db)).not.toContain("task_graph_nodes");
      expect(db.get("SELECT seq FROM sqlite_sequence WHERE name = 'task_graph_steps'")).toEqual({ seq: 500 });
      expect(db.get("SELECT count(*) AS n FROM sqlite_sequence WHERE name = 'task_graph_nodes'")).toEqual({ n: 0 });
      expect(db.all("PRAGMA foreign_key_check")).toEqual([]);
    }
    const next = Number(
      db.run("INSERT INTO task_graph_steps (graph_id, node_key, title, status, created_at, updated_at) VALUES (?, 'new', 'new', 'pending', 0, 0)", gid).lastInsertRowid,
    );
    expect(next).toBe(501);
  });

  it("全新的库：0023 建出旧表、0025 拷 0 行再删掉，只剩 task_graph_steps", () => {
    dir = mkdtempSync(join(tmpdir(), "agent-hub-0025-"));
    const db = openDatabase(join(dir, "hub.sqlite"));
    migrate(db, migrationsDir);
    expect(tableNames(db)).toContain("task_graph_steps");
    expect(tableNames(db)).not.toContain("task_graph_nodes");
    expect(db.get("SELECT count(*) AS n FROM task_graph_steps")).toEqual({ n: 0 });
    db.close();
  });
});

describe("0026_task_graph_auto_dispatch：补齐图目标与步骤自动开工列，且回退 8 / 25 幂等重跑不丢数据", () => {
  it("从 0025 升级到 0026：已有图与步骤保留原值、新列补默认值，写入非空新列后回退 user_version = 8 和 25 重跑完全幂等", () => {
    const db = m3Db();
    migrate(db, migrationsUpTo(25));
    const gid = Number(
      db.run(
        "INSERT INTO task_graphs (project_id, pm_id, conversation_id, title, status, created_at, updated_at) VALUES (2, 1, 1, '旧图', 'active', 10, 10)",
      ).lastInsertRowid,
    );
    db.run("INSERT INTO task_graphs (id, project_id, pm_id, conversation_id, title, status, created_at, updated_at) VALUES (300, 2, 1, 1, '已删图', 'cancelled', 10, 10)");
    db.run("DELETE FROM task_graphs WHERE id = 300");

    db.run(
      "INSERT INTO task_graph_steps (graph_id, node_key, title, status, waiting_for, skipped, sort_order, created_at, updated_at) VALUES (?, 'impl', '实现', 'waiting', 'pm', 0, 0, 10, 10)",
      gid,
    );
    db.run(
      "INSERT INTO task_graph_steps (graph_id, node_key, title, status, waiting_for, skipped, sort_order, created_at, updated_at) VALUES (?, 'review', '审查', 'pending', NULL, 0, 1, 10, 10)",
      gid,
    );
    db.run("INSERT INTO task_graph_edges (graph_id, from_key, to_key) VALUES (?, 'impl', 'review')", gid);

    expect(migrate(db, migrationsUpTo(26))).toMatchObject({ from: 25, to: 26, applied: [26] });
    expect(db.get("SELECT id, title, goal, status FROM task_graphs WHERE id = ?", gid)).toEqual({
      id: gid,
      title: "旧图",
      goal: null,
      status: "active",
    });
    expect(
      db.all(
        "SELECT node_key, brief, vendor, model, effort, readonly, max_time_ms, confirm, review, base, pm_note, status, waiting_for FROM task_graph_steps WHERE graph_id = ? ORDER BY sort_order",
        gid,
      ),
    ).toEqual([
      {
        node_key: "impl",
        brief: null,
        vendor: null,
        model: null,
        effort: null,
        readonly: 0,
        max_time_ms: null,
        confirm: 0,
        review: 0,
        base: null,
        pm_note: null,
        status: "waiting",
        waiting_for: "pm",
      },
      {
        node_key: "review",
        brief: null,
        vendor: null,
        model: null,
        effort: null,
        readonly: 0,
        max_time_ms: null,
        confirm: 0,
        review: 0,
        base: null,
        pm_note: null,
        status: "pending",
        waiting_for: null,
      },
    ]);
    expect(db.all("SELECT * FROM task_graph_edges WHERE graph_id = ?", gid)).toEqual([
      { graph_id: gid, from_key: "impl", to_key: "review" },
    ]);

    // 写入所有新列的非空值与布尔 1，验证 CHECK 约束与回退 8 / 25 重复执行零丢失
    db.run("UPDATE task_graphs SET goal = '实现自动交棒引擎' WHERE id = ?", gid);
    db.run(
      `UPDATE task_graph_steps
          SET brief = '审查实现并补测试',
              vendor = 'codex',
              model = 'gpt-5',
              effort = 'high',
              readonly = 1,
              max_time_ms = 3600000,
              confirm = 1,
              review = 1,
              base = 'main',
              pm_note = '放行说明'
        WHERE graph_id = ? AND node_key = 'review'`,
      gid,
    );
    expect(() =>
      db.run("UPDATE task_graph_steps SET readonly = 2 WHERE graph_id = ? AND node_key = 'impl'", gid),
    ).toThrow(/CHECK/);
    expect(() =>
      db.run("UPDATE task_graph_steps SET confirm = 2 WHERE graph_id = ? AND node_key = 'impl'", gid),
    ).toThrow(/CHECK/);
    expect(() =>
      db.run("UPDATE task_graph_steps SET review = 2 WHERE graph_id = ? AND node_key = 'impl'", gid),
    ).toThrow(/CHECK/);

    const graphsSnapshot = db.all("SELECT * FROM task_graphs ORDER BY id");
    const stepsSnapshot = db.all("SELECT * FROM task_graph_steps ORDER BY id");
    const edgesSnapshot = db.all("SELECT * FROM task_graph_edges ORDER BY graph_id, from_key, to_key");

    for (const rewindTo of [25, 8, 25, 24, 8]) {
      db.exec(`PRAGMA user_version = ${rewindTo}`);
      expect(() => migrate(db, migrationsDir)).not.toThrow();
      expect(userVersion(db)).toBe(LATEST_VERSION);
      expect(db.all("SELECT * FROM task_graphs ORDER BY id")).toEqual(graphsSnapshot);
      expect(db.all("SELECT * FROM task_graph_steps ORDER BY id")).toEqual(stepsSnapshot);
      expect(db.all("SELECT * FROM task_graph_edges ORDER BY graph_id, from_key, to_key")).toEqual(edgesSnapshot);
      expect(db.get("SELECT seq FROM sqlite_sequence WHERE name = 'task_graphs'")).toEqual({ seq: 300 });
      expect(db.all("PRAGMA foreign_key_check")).toEqual([]);
    }

    const nextGid = Number(
      db.run(
        "INSERT INTO task_graphs (project_id, pm_id, conversation_id, title, status, created_at, updated_at) VALUES (2, 1, 1, '新图', 'active', 20, 20)",
      ).lastInsertRowid,
    );
    expect(nextGid).toBe(301);
  });
});

describe("0027_vendor_switch：从 0026 升级与幂等回退验证", () => {
  it("建好 session_preamble_seen 与 handovers 索引，自动回填存量已读会话，回退 user_version = 8 / 26 重复迁移零报错零丢失", () => {
    const db = m3Db();
    migrate(db, migrationsUpTo(26));
    expect(userVersion(db)).toBe(26);

    // 准备 3 个 generation > 1 的会话：
    // sDone：has_completed_turn = 1（应回填）
    // sSeenMsg：has_completed_turn = 0，但 session.renewed 已标 seen: true（应回填）
    // sUnread：刚切换尚未读过（不应回填）
    const insertGenSession = (gen: number, done: number): number =>
      Number(
        db.run(
          `INSERT INTO agent_sessions (role, conversation_id, pm_id, vendor, vendor_session_id, cwd, generation, status, has_completed_turn, created_at, updated_at)
           VALUES ('pm', 1, 1, 'codex', ?, '/tmp', ?, 'idle', ?, 50, 60)`,
          `uuid-${gen}`,
          gen,
          done,
        ).lastInsertRowid,
      );
    const sDone = insertGenSession(2, 1);
    const sSeenMsg = insertGenSession(3, 0);
    const sUnread = insertGenSession(4, 0);
    db.run(
      `INSERT INTO messages (conversation_id, sender, kind, text, meta, dedupe_key, created_at, updated_at)
       VALUES (1, 'system', 'text', '旧摘要', ?, 'sys:seen', 65, 70)`,
      JSON.stringify({ event: "session.renewed", sessionId: sSeenMsg, fromSessionId: sDone, seen: true }),
    );
    db.run(
      `INSERT INTO messages (conversation_id, sender, kind, text, meta, dedupe_key, created_at, updated_at)
       VALUES (1, 'system', 'text', '未读摘要', ?, 'sys:unseen', 75, 80)`,
      JSON.stringify({ event: "session.renewed", sessionId: sUnread, fromSessionId: sSeenMsg }),
    );

    expect(migrate(db, migrationsUpTo(27))).toMatchObject({ from: 26, to: 27, applied: [27] });
    expect(db.all("SELECT session_id, seen_at FROM session_preamble_seen ORDER BY session_id")).toEqual([
      { session_id: sDone, seen_at: 60 },
      { session_id: sSeenMsg, seen_at: 70 },
    ]);

    // 查询计划验证：to_session_id 与 (conversation_id, id DESC) 均走索引
    const planToSession = db
      .all<{ detail: string }>("EXPLAIN QUERY PLAN SELECT * FROM handovers WHERE to_session_id = 2 AND status = 'switched'")
      .map((r) => r.detail)
      .join("\n");
    expect(planToSession).toContain("handovers_to_session");
    const planConv = db
      .all<{ detail: string }>("EXPLAIN QUERY PLAN SELECT text, cut_message_id FROM handovers WHERE conversation_id = 1 ORDER BY id DESC LIMIT 1")
      .map((r) => r.detail)
      .join("\n");
    expect(planConv).toContain("handovers_conversation");

    // ON DELETE CASCADE 验证
    const sTemp = insertGenSession(5, 0);
    db.run("INSERT INTO session_preamble_seen (session_id, seen_at) VALUES (?, 99)", sTemp);
    db.run("DELETE FROM agent_sessions WHERE id = ?", sTemp);
    expect(db.get("SELECT 1 AS x FROM session_preamble_seen WHERE session_id = ?", sTemp)).toBeUndefined();

    // 手动标记 sUnread 已读后，回退 26 与 8 重跑迁移，记录完整保留、幂等无报错
    db.run("INSERT INTO session_preamble_seen (session_id, seen_at) VALUES (?, 123)", sUnread);
    const snapshot = db.all("SELECT * FROM session_preamble_seen ORDER BY session_id");
    for (const rewindTo of [26, 8, 26]) {
      db.exec(`PRAGMA user_version = ${rewindTo}`);
      expect(() => migrate(db, migrationsDir)).not.toThrow();
      expect(userVersion(db)).toBe(LATEST_VERSION);
      expect(db.all("SELECT * FROM session_preamble_seen ORDER BY session_id")).toEqual(snapshot);
      expect(db.all("PRAGMA foreign_key_check")).toEqual([]);
    }
  });
});

describe("0028_review_workers：审查 Worker 不挂分支", () => {
  it("worktree 的 Worker 要么有分支、要么有 review_json；在主文件夹里干的不能有 review_json；老数据、外键原样；再跑一遍也行", () => {
    const db = m2Db();
    migrate(db, migrationsUpTo(27));
    insertWorker(db);
    const before = db.all("SELECT * FROM workers");
    migrate(db, migrationsDir);
    expect(rowsInOldShape(db, "workers", before)).toEqual(before);
    expect(db.get("SELECT review_json FROM workers WHERE id = 1")).toEqual({ review_json: null });
    expect(() => db.run("UPDATE workers SET branch = NULL WHERE id = 1")).toThrow(/CHECK/);
    db.run("UPDATE workers SET branch = NULL, review_json = ? WHERE id = 1", JSON.stringify({ branch: "hub/1-impl", snapshot: null }));
    expect(() => db.run("UPDATE workers SET workspace = 'main', worktree_path = NULL WHERE id = 1")).toThrow(/CHECK/);
    expect(db.all("PRAGMA foreign_key_check")).toEqual([]);
    const after = db.all("SELECT * FROM workers");
    db.exec("PRAGMA user_version = 27");
    migrate(db, migrationsDir);
    expect(db.all("SELECT * FROM workers")).toEqual(after);
    const plan = db.all<{ detail: string }>("EXPLAIN QUERY PLAN SELECT id FROM workers WHERE worktree_path = ?", "/x").map((r) => r.detail).join("\n");
    expect(plan).toContain("workers_worktree_path");
  });
});

describe("0029_user_blockers：要用户动手的阻塞", () => {
  it("从 0028 升级建表；一个原因一条、每个对话一张卡；删一个对话只删它的卡；步骤离开等用户自动解开；回退 8 / 28 重跑零报错零丢失", () => {
    const db = m2Db();
    migrate(db, migrationsUpTo(28));
    insertWorker(db);
    expect(migrate(db, migrationsUpTo(29))).toMatchObject({ from: 28, to: 29, applied: [29] });

    db.exec(`
      INSERT INTO conversations (id, kind, pm_id, project_id, title, created_at) VALUES (30, 'worker', 1, 2, '另一个对话', 50);
      INSERT INTO task_graphs (id, project_id, pm_id, conversation_id, title, status, created_at, updated_at) VALUES (40, 2, 1, 1, '验收', 'active', 60, 60);
      INSERT INTO task_graph_steps (id, graph_id, node_key, title, status, waiting_for, sort_order, created_at, updated_at)
        VALUES (41, 40, 'a', '验收 A', 'waiting', 'user', 0, 60, 60), (42, 40, 'b', '验收 B', 'waiting', 'user', 1, 60, 60);
      INSERT INTO messages (id, conversation_id, sender, kind, text, meta, dedupe_key, created_at, updated_at)
        VALUES (51, 1, 'agent', 'text', 'agy 没登录', '{"needsUser":true,"blockerRef":{"blockerId":7}}', 'ask:51', 60, 60),
               (52, 30, 'agent', 'text', 'agy 没登录', '{"needsUser":true,"blockerRef":{"blockerId":7}}', 'ask:52', 60, 60);
      INSERT INTO user_blockers (id, kind, vendor, device, status, rechecked_as, created_at, updated_at)
        VALUES (7, 'vendor_signed_out', 'agy', '东京', 'open', NULL, 60, 60);
      INSERT INTO user_blocker_cards (blocker_id, conversation_id, message_id) VALUES (7, 1, 51), (7, 30, 52);
      INSERT INTO user_blocker_steps (step_id, blocker_id) VALUES (41, 7), (42, 7);
      INSERT INTO user_blocker_workers (blocker_id, worker_id, message_ids_json) VALUES (7, 1, '[51]');
    `);
    expect(() =>
      db.run("INSERT INTO user_blockers (kind, vendor, device, status, created_at, updated_at) VALUES ('vendor_signed_out', 'agy', '东京', 'open', 70, 70)"),
    ).toThrow(/UNIQUE/);
    expect(() => db.run("INSERT INTO user_blocker_cards (blocker_id, conversation_id, message_id) VALUES (7, 1, 52)")).toThrow(/UNIQUE|PRIMARY/);

    // 步骤离开等用户：触发器删掉它被卡着的记录
    db.run("UPDATE task_graph_steps SET status = 'running', waiting_for = NULL WHERE id = 42");
    expect(db.all("SELECT step_id FROM user_blocker_steps ORDER BY step_id")).toEqual([{ step_id: 41 }]);

    const tables = ["user_blockers", "user_blocker_cards", "user_blocker_steps", "user_blocker_workers"];
    const snapshot = () => Object.fromEntries(tables.map((t) => [t, db.all(`SELECT * FROM ${t} ORDER BY 1, 2`)]));
    const before = snapshot();
    for (const rewindTo of [28, 8, 28]) {
      db.exec(`PRAGMA user_version = ${rewindTo}`);
      expect(() => migrate(db, migrationsDir)).not.toThrow();
      expect(userVersion(db)).toBe(LATEST_VERSION);
      expect(snapshot()).toEqual(before);
      expect(db.all("PRAGMA foreign_key_check")).toEqual([]);
      db.run("UPDATE task_graph_steps SET status = 'waiting', waiting_for = 'user' WHERE id = 42");
      db.run("INSERT INTO user_blocker_steps (step_id, blocker_id) VALUES (42, 7)");
      db.run("UPDATE task_graph_steps SET status = 'running', waiting_for = NULL WHERE id = 42");
      expect(snapshot()).toEqual(before);
    }

    // 清掉一个对话（项目经理到期清理先删消息再删对话）：只少了它那张卡，阻塞和别的对话的卡、被卡住的步骤都还在
    db.run("DELETE FROM messages WHERE conversation_id = 30");
    db.run("DELETE FROM conversations WHERE id = 30");
    expect(db.all("SELECT blocker_id, conversation_id FROM user_blocker_cards")).toEqual([{ blocker_id: 7, conversation_id: 1 }]);
    expect(db.get<{ n: number }>("SELECT count(*) AS n FROM user_blockers")!.n).toBe(1);
    expect(db.all("SELECT step_id FROM user_blocker_steps")).toEqual([{ step_id: 41 }]);

    // 阻塞本身删掉时，卡、步骤、Worker 的记录一起没
    db.run("DELETE FROM user_blockers WHERE id = 7");
    for (const t of tables) expect(db.get<{ n: number }>(`SELECT count(*) AS n FROM ${t}`)!.n).toBe(0);
    expect(db.all("PRAGMA foreign_key_check")).toEqual([]);
  });
});

describe("0030_deliverables：总助条目挂交付物的旁表", () => {
  it.each([28, 29])("从 %i 升级：老条目原样、没有交付物行；条目删掉时交付物跟着删；退回 user_version = 29 重跑不丢数据", (from) => {
    const db = m3Db();
    migrate(db, migrationsUpTo(from));
    expect(db.get("SELECT name FROM sqlite_master WHERE name = 'router_item_deliverables'")).toBeUndefined();
    expect(db.get("SELECT name FROM sqlite_master WHERE name = 'user_blockers'") !== undefined).toBe(from >= 29);
    const itemId = Number(
      db.run(
        `INSERT INTO router_items (pm_id, project_id, conversation_id, kind, status, summary, created_at, updated_at)
         VALUES (1, 2, 1, 'report', 'unread', '方案写好了', 100, 100)`,
      ).lastInsertRowid,
    );
    if (from >= 29) {
      db.run(
        "INSERT INTO user_blockers (id, kind, vendor, device, status, rechecked_as, created_at, updated_at) VALUES (7, 'vendor_signed_out', 'agy', '东京', 'open', NULL, 60, 60)",
      );
    }
    const before = db.all("SELECT * FROM router_items");
    const blockers = from >= 29 ? db.all("SELECT * FROM user_blockers") : [];
    expect(migrate(db, migrationsDir)).toMatchObject({ from, to: LATEST_VERSION });
    expect(userVersion(db)).toBe(LATEST_VERSION);
    expect(db.all("SELECT * FROM router_items")).toEqual(before);
    expect(db.all("SELECT * FROM user_blockers")).toEqual(blockers);
    expect(db.all("SELECT * FROM router_item_deliverables")).toEqual([]);

    const json = JSON.stringify([{ label: "方案", path: "/tmp/plan.md" }]);
    db.run("INSERT INTO router_item_deliverables (item_id, deliverables_json) VALUES (?, ?)", itemId, json);
    db.exec("PRAGMA user_version = 29");
    migrate(db, migrationsDir);
    expect(db.all("SELECT * FROM router_item_deliverables")).toEqual([{ item_id: itemId, deliverables_json: json }]);
    expect(db.all("SELECT * FROM user_blockers")).toEqual(blockers);

    db.run("DELETE FROM router_items WHERE id = ?", itemId);
    expect(db.all("SELECT * FROM router_item_deliverables")).toEqual([]);
    expect(db.all("PRAGMA foreign_key_check")).toEqual([]);
  });
});

describe("0031_loaded_skills：项目经理加载过的技能", () => {
  it.each([28, 29, 30])("从 %i 升级：建 loaded_skills、handovers 多一列 skills_section，老交接、提醒卡、交付物原样；回退 8 / 28 / 29 / 30 重跑不丢数据", (from) => {
    const db = m3Db();
    migrate(db, migrationsUpTo(from));
    expect(db.get("SELECT name FROM sqlite_master WHERE name = 'loaded_skills'")).toBeUndefined();
    db.run(
      `INSERT INTO agent_sessions (id, role, conversation_id, pm_id, vendor, vendor_session_id, cwd, generation, created_at, updated_at)
       VALUES (90, 'pm', 1, 1, 'claude', 'gen-90', '/tmp', 9, 0, 0)`,
    );
    db.run(
      `INSERT INTO handovers (conversation_id, from_session_id, auto, status, text, preamble, created_at, updated_at)
       VALUES (1, 90, 1, 'switched', '交接', '开场', 1, 2)`,
    );
    if (from >= 29) {
      db.run(
        "INSERT INTO user_blockers (id, kind, vendor, device, status, rechecked_as, created_at, updated_at) VALUES (7, 'vendor_signed_out', 'agy', '东京', 'open', NULL, 60, 60)",
      );
    }
    if (from >= 30) {
      const itemId = Number(
        db.run(
          `INSERT INTO router_items (pm_id, project_id, conversation_id, kind, status, summary, created_at, updated_at)
           VALUES (1, 2, 1, 'report', 'unread', '方案写好了', 100, 100)`,
        ).lastInsertRowid,
      );
      db.run("INSERT INTO router_item_deliverables (item_id, deliverables_json) VALUES (?, ?)", itemId, '[{"label":"方案","path":"/tmp/plan.md"}]');
    }
    const before = db.all("SELECT * FROM handovers ORDER BY id");
    const others = () => ({
      blockers: from >= 29 ? db.all("SELECT * FROM user_blockers") : [],
      deliverables: from >= 30 ? db.all("SELECT * FROM router_item_deliverables") : [],
    });
    const othersBefore = others();

    expect(migrate(db, migrationsDir)).toMatchObject({ from, to: LATEST_VERSION });
    expect(rowsInOldShape(db, "handovers", before)).toEqual(before);
    expect(db.all("SELECT skills_section FROM handovers")).toEqual([{ skills_section: null }]);
    expect(others()).toEqual(othersBefore);

    db.run("UPDATE handovers SET skills_section = '## 技能'");
    db.run(
      `INSERT INTO loaded_skills (conversation_id, skill_key, name, path, source, generation, loaded_at)
       VALUES (1, '/s/a/SKILL.md', 'a', '/s/a/SKILL.md', 'model', 9, 5)`,
    );
    expect(() => db.run(
      `INSERT INTO loaded_skills (conversation_id, skill_key, name, path, source, generation, loaded_at)
       VALUES (1, '/s/b/SKILL.md', 'b', '/s/b/SKILL.md', 'bogus', 9, 5)`,
    )).toThrow(/CHECK/);
    const handovers = db.all("SELECT * FROM handovers ORDER BY id");
    const skills = db.all("SELECT * FROM loaded_skills");
    for (const rewindTo of [30, 29, 28, 8]) {
      db.exec(`PRAGMA user_version = ${rewindTo}`);
      expect(() => migrate(db, migrationsDir)).not.toThrow();
      expect(userVersion(db)).toBe(LATEST_VERSION);
      expect(db.all("SELECT * FROM handovers ORDER BY id")).toEqual(handovers);
      expect(db.all("SELECT * FROM loaded_skills")).toEqual(skills);
      expect(others()).toEqual(othersBefore);
      expect(db.all("PRAGMA foreign_key_check")).toEqual([]);
    }
    const plan = db
      .all<{ detail: string }>("EXPLAIN QUERY PLAN SELECT name FROM loaded_skills WHERE conversation_id = 1 AND generation = 9 ORDER BY loaded_at DESC")
      .map((r) => r.detail)
      .join("\n");
    expect(plan).toContain("loaded_skills_generation");
  });
});

describe("0032_project_catalogs：总助的项目目录", () => {
  it.each([23, 30, 31])("从 %i 升级：建 project_catalogs、删 router_pm_notes，别的数据原样；回退 31 / 8 重跑不丢档案", (from) => {
    const db = m3Db();
    migrate(db, migrationsUpTo(from));
    db.run("INSERT INTO router_pm_notes (pm_id, text, session_id, updated_at) VALUES (1, '旧备忘', NULL, 0)");
    const projects = db.all("SELECT * FROM projects ORDER BY id");
    const items = db.all("SELECT * FROM router_items ORDER BY id");

    expect(migrate(db, migrationsDir)).toMatchObject({ from, to: LATEST_VERSION });
    expect(tableNames(db)).toContain("project_catalogs");
    expect(tableNames(db)).not.toContain("router_pm_notes");
    expect(db.all("SELECT * FROM projects ORDER BY id")).toEqual(projects);
    expect(db.all("SELECT * FROM router_items ORDER BY id")).toEqual(items);

    db.run(
      `INSERT INTO project_catalogs (project_id, catalog_json, cut_message_id, refreshed_at, forced, attempts, updated_at)
       VALUES (2, '{"oneLiner":"x"}', 5, 10, 0, 0, 10)`,
    );
    expect(() => db.run("INSERT INTO project_catalogs (project_id, forced, updated_at) VALUES (2, 2, 0)")).toThrow();
    const catalogs = db.all("SELECT * FROM project_catalogs");
    for (const rewindTo of [31, 8]) {
      db.exec(`PRAGMA user_version = ${rewindTo}`);
      expect(() => migrate(db, migrationsDir)).not.toThrow();
      expect(userVersion(db)).toBe(LATEST_VERSION);
      expect(db.all("SELECT * FROM project_catalogs")).toEqual(catalogs);
      expect(tableNames(db)).not.toContain("router_pm_notes");
      expect(db.all("PRAGMA foreign_key_check")).toEqual([]);
    }
  });

  it("删项目时档案跟着删", () => {
    const db = m3Db();
    migrate(db, migrationsDir);
    db.run("INSERT INTO conversations (id, kind, pm_id, title, created_at) VALUES (50, 'project_group', 2, '旧', 0)");
    db.run("INSERT INTO projects (id, name, status, pm_id, conversation_id, created_at, updated_at) VALUES (50, '旧', 'archived', 2, 50, 0, 0)");
    db.run("INSERT INTO project_catalogs (project_id, forced, updated_at) VALUES (50, 1, 0)");
    db.run("DELETE FROM projects WHERE id = 50");
    expect(db.all("SELECT * FROM project_catalogs")).toEqual([]);
    expect(db.all("PRAGMA foreign_key_check")).toEqual([]);
  });
});

describe("0033_pm_capabilities：每个项目经理的能力选择", () => {
  it.each([31, 32])("从 %i 升级到 33：建 pm_capability_policies 与 pm_capability_overrides，保留已有数据，回退 32 重跑幂等", (from) => {
    const db = m3Db();
    migrate(db, migrationsUpTo(from));
    if (from >= 32) {
      db.run(
        `INSERT INTO project_catalogs (project_id, catalog_json, cut_message_id, refreshed_at, forced, attempts, updated_at)
         VALUES (2, '{"oneLiner":"keep"}', 5, 10, 0, 0, 10)`,
      );
    }
    const pmsBefore = db.all<Record<string, unknown>>("SELECT * FROM pms ORDER BY id");

    expect(migrate(db, migrationsDir)).toMatchObject({ from, to: LATEST_VERSION });
    expect(LATEST_VERSION).toBeGreaterThanOrEqual(33);
    expect(tableNames(db)).toContain("pm_capability_policies");
    expect(tableNames(db)).toContain("pm_capability_overrides");
    expect(db.all("SELECT * FROM pms ORDER BY id")).toEqual(withoutDroppedColumns("pms", pmsBefore));
    if (from >= 32) {
      expect(db.all("SELECT catalog_json FROM project_catalogs WHERE project_id = 2")).toEqual([
        { catalog_json: '{"oneLiner":"keep"}' },
      ]);
    }

    db.run("INSERT INTO pm_capability_policies (pm_id, kind, base, updated_at) VALUES (1, 'mcp', 'none', 100)");
    db.run("INSERT INTO pm_capability_overrides (pm_id, item_key, enabled, updated_at) VALUES (1, 'skill:aws-auth', 0, 100)");
    expect(() =>
      db.run("INSERT INTO pm_capability_policies (pm_id, kind, base, updated_at) VALUES (1, 'bogus', 'all', 100)"),
    ).toThrow(/CHECK/);
    expect(() =>
      db.run("INSERT INTO pm_capability_overrides (pm_id, item_key, enabled, updated_at) VALUES (1, 'mcp:x', 2, 100)"),
    ).toThrow(/CHECK/);

    const policies = db.all("SELECT * FROM pm_capability_policies");
    const overrides = db.all("SELECT * FROM pm_capability_overrides");
    db.exec("PRAGMA user_version = 32");
    expect(() => migrate(db, migrationsDir)).not.toThrow();
    expect(userVersion(db)).toBe(LATEST_VERSION);
    expect(db.all("SELECT * FROM pm_capability_policies")).toEqual(policies);
    expect(db.all("SELECT * FROM pm_capability_overrides")).toEqual(overrides);
    expect(db.all("PRAGMA foreign_key_check")).toEqual([]);
  });
});

describe("0034_feishu", () => {
  it("从 0033 升级保留账本，约束群绑定与投影，并可重复启动", () => {
    const db = m3Db();
    migrate(db, migrationsUpTo(33));
    const pms = db.all("SELECT * FROM pms ORDER BY id");
    expect(migrate(db, migrationsUpTo(34))).toMatchObject({ from: 33, to: 34 });
    expect(db.all("SELECT * FROM pms ORDER BY id")).toEqual(pms);

    const insertChat = (id: string, target: string, pmId: number | null) => db.run(
      `INSERT INTO feishu_chats (chat_id, target, pm_id, name, label, created_at, updated_at) VALUES (?, ?, ?, '群', '群', 0, 0)`,
      id, target, pmId,
    );
    insertChat("oc_router", "router", null);
    insertChat("oc_pm", "pm", 1);
    expect(() => insertChat("oc_duplicate_router", "router", null)).toThrow(/UNIQUE/);
    expect(() => insertChat("oc_duplicate_pm", "pm", 1)).toThrow(/UNIQUE/);
    expect(() => insertChat("oc_bad_router", "router", 2)).toThrow(/CHECK/);
    expect(() => insertChat("oc_missing_pm", "pm", 999_999)).toThrow(/FOREIGN KEY/);
    expect(() => db.run("UPDATE feishu_chats SET guest_tier = 'invalid'")).toThrow(/CHECK/);
    expect(() => db.run("UPDATE feishu_chats SET trigger_mode = 'invalid'")).toThrow(/CHECK/);
    db.run("INSERT INTO feishu_app VALUES (1, 'cli_fixture', 'feishu', 'ou_fixture_bot', '机器人', 'ou_fixture_owner', 1, 0, 0)");
    expect(() => db.run("INSERT INTO feishu_app VALUES (2, 'cli_other', 'feishu', 'ou_fixture_bot', '机器人', NULL, 1, 0, 0)")).toThrow(/CHECK/);
    const insertPost = (chatId: string, state: string) => db.run(
      "INSERT INTO feishu_posts VALUES ('message', 1, 0, ?, 'om_fixture', 'card_fixture', 0, ?, 0)", chatId, state,
    );
    expect(() => insertPost("oc_missing", "final")).toThrow(/FOREIGN KEY/);
    expect(() => insertPost("oc_pm", "invalid")).toThrow(/CHECK/);
    insertPost("oc_pm", "card_pending");
    expect(() => insertPost("oc_pm", "final")).toThrow(/UNIQUE/);

    const command = (clientId: string) => db.run(
      `INSERT INTO router_commands (client_id, input_text, vendor, status, created_at, updated_at) VALUES (?, '内容', 'claude', 'planning', 0, 0)`, clientId,
    ).lastInsertRowid;
    const older = command("older");
    const newer = command("newer");
    for (const id of [newer, older]) db.run("UPDATE router_commands SET status = 'answered' WHERE id = ?", id);
    expect(db.all("SELECT command_id FROM feishu_router_events ORDER BY id")).toEqual([{ command_id: newer }, { command_id: older }]);
    expect(() => db.run("INSERT INTO feishu_router_events DEFAULT VALUES")).toThrow(/CHECK/);
    const chats = db.all("SELECT * FROM feishu_chats ORDER BY chat_id");
    const posts = db.all("SELECT * FROM feishu_posts");
    db.exec("PRAGMA user_version = 33");
    expect(migrate(db, migrationsUpTo(34))).toMatchObject({ from: 33, to: 34 });
    expect(migrate(db, migrationsUpTo(34))).toMatchObject({ from: 34, to: 34 });
    expect(db.all("SELECT * FROM feishu_chats ORDER BY chat_id")).toEqual(chats);
    expect(db.all("SELECT * FROM feishu_posts")).toEqual(posts);
    expect(db.all("SELECT command_id FROM feishu_router_events ORDER BY id")).toHaveLength(2);
    db.run("DELETE FROM router_commands WHERE id = ?", newer);
    db.run("DELETE FROM feishu_chats WHERE chat_id = 'oc_pm'");
    expect(db.all("SELECT command_id FROM feishu_router_events")).toEqual([{ command_id: older }]);
    expect(db.all("SELECT * FROM feishu_posts")).toEqual([]);
    expect(db.all("PRAGMA foreign_key_check")).toEqual([]);
    expect(db.all<{ detail: string }>("EXPLAIN QUERY PLAN SELECT session_id FROM messages WHERE session_id = ? AND status IN ('delivered', 'processing')", 1)
      .some((step) => step.detail.includes("messages_in_flight"))).toBe(true);
  });
});

describe("0038_pm_looks（docs/slime-cohesion-design.md）", () => {
  it("从 37 升级：建一张空的 pm_looks 表，老数据一个字不变；回退 8 / 37 重跑不报错、不丢已存的形象", () => {
    const db = m3Db();
    migrate(db, migrationsUpTo(37));
    const pms = db.all("SELECT * FROM pms ORDER BY id");
    expect(migrate(db, migrationsUpTo(38))).toMatchObject({ from: 37, to: 38 });
    expect(db.all("SELECT * FROM pms ORDER BY id")).toEqual(pms);
    expect(db.all("SELECT * FROM pm_looks")).toEqual([]);

    db.run("INSERT INTO pm_looks (pm_id, fruit, color, updated_at) VALUES (1, 'persimmon', 'sky', 100)");
    db.run("INSERT INTO pm_looks (pm_id, fruit, color, updated_at) VALUES (2, NULL, 'teal', 100)");
    expect(() => db.run("INSERT INTO pm_looks (pm_id, fruit, color, updated_at) VALUES (1, 'kiwi', NULL, 100)")).toThrow(/UNIQUE|PRIMARY/);
    expect(() => db.run("INSERT INTO pm_looks (pm_id, fruit, color, updated_at) VALUES (999999, 'kiwi', NULL, 100)")).toThrow(/FOREIGN KEY/);
    const looks = db.all("SELECT * FROM pm_looks ORDER BY pm_id");
    for (const from of [8, 37]) {
      db.exec(`PRAGMA user_version = ${from}`);
      expect(() => migrate(db, migrationsDir)).not.toThrow();
      expect(userVersion(db)).toBe(LATEST_VERSION);
      expect(db.all("SELECT * FROM pm_looks ORDER BY pm_id")).toEqual(looks);
    }
    expect(db.all("PRAGMA foreign_key_check")).toEqual([]);
  });

  it("删项目经理时它在 pm_looks 的那一行跟着删", () => {
    const db = m3Db();
    migrate(db, migrationsDir);
    const pmId = db.run("INSERT INTO pms (name, vendor, persona, created_at) VALUES ('临时', 'claude', '', 1)").lastInsertRowid;
    db.run("INSERT INTO pm_looks (pm_id, fruit, color, updated_at) VALUES (?, 'kiwi', 'sakura', 100)", pmId);
    db.run("INSERT INTO pm_looks (pm_id, fruit, color, updated_at) VALUES (1, 'lime', NULL, 100)");
    db.run("DELETE FROM pms WHERE id = ?", pmId);
    expect(db.all("SELECT pm_id FROM pm_looks")).toEqual([{ pm_id: 1 }]);
  });
});

describe("0039_feishu_avatar_look（docs/slime-cohesion-design.md）", () => {
  it("feishu_avatars 改按形象键认、清空旧的水果缓存；群上记的旧水果名清空，已是形象键的不动；回退 37 / 38 重跑不报错", () => {
    const db = m3Db();
    migrate(db, migrationsUpTo(38));
    db.run("INSERT INTO feishu_avatars (fruit, image_key, content_sha256, uploaded_at) VALUES ('kiwi', 'img_kiwi', 'h', 1)");
    const insertChat = (id: string, pmId: number, avatar: string | null) =>
      db.run(`INSERT INTO feishu_chats (chat_id, target, pm_id, name, label, avatar_fruit, created_at, updated_at) VALUES (?, 'pm', ?, '群', '群', ?, 0, 0)`, id, pmId, avatar);
    insertChat("oc_old", 1, "kiwi");
    insertChat("oc_new", 2, "kiwi:sky");
    expect(migrate(db, migrationsUpTo(39))).toMatchObject({ from: 38, to: 39 });
    expect(db.all("SELECT * FROM feishu_avatars")).toEqual([]);
    db.run("INSERT INTO feishu_avatars (look, image_key, content_sha256, uploaded_at) VALUES ('kiwi:sky', 'img_1', 'h1', 2)");
    expect(() => db.run("INSERT INTO feishu_avatars (look, image_key, content_sha256, uploaded_at) VALUES ('kiwi:sky', 'img_2', 'h2', 2)")).toThrow(/UNIQUE|PRIMARY/);
    expect(db.all("SELECT chat_id, avatar_fruit FROM feishu_chats ORDER BY chat_id")).toEqual([
      { chat_id: "oc_new", avatar_fruit: "kiwi:sky" },
      { chat_id: "oc_old", avatar_fruit: null },
    ]);
    for (const from of [37, 38]) {
      db.exec(`PRAGMA user_version = ${from}`);
      expect(() => migrate(db, migrationsDir)).not.toThrow();
      expect(userVersion(db)).toBe(LATEST_VERSION);
      expect(db.all("SELECT chat_id, avatar_fruit FROM feishu_chats ORDER BY chat_id")).toEqual([
        { chat_id: "oc_new", avatar_fruit: "kiwi:sky" },
        { chat_id: "oc_old", avatar_fruit: null },
      ]);
    }
    expect(db.all<{ name: string }>("PRAGMA table_info(feishu_avatars)").map((c) => c.name)).toEqual(["look", "image_key", "content_sha256", "uploaded_at"]);
    expect(db.all("PRAGMA foreign_key_check")).toEqual([]);
  });
});

describe("0040_feishu_router_settings_post", () => {
  it("从 0039 升级保留已有 feishu_posts，允许 router_settings 行，回退 39 重跑幂等", () => {
    const db = m3Db();
    migrate(db, migrationsUpTo(39));
    db.run("INSERT INTO feishu_chats (chat_id, target, pm_id, name, label, created_at, updated_at) VALUES ('oc_router', 'router', NULL, '总助', '总助', 0, 0)");
    db.run("INSERT INTO feishu_chats (chat_id, target, pm_id, name, label, created_at, updated_at) VALUES ('oc_pm', 'pm', 1, '小林', '小林', 0, 0)");
    db.run("INSERT INTO feishu_posts VALUES ('chat_policy', 1, 0, 'oc_pm', 'om_p1', 'card_p1', 2, 'final', NULL, 10)");
    const before = db.all("SELECT * FROM feishu_posts");

    expect(migrate(db, migrationsUpTo(40))).toMatchObject({ from: 39, to: 40 });
    expect(db.all("SELECT * FROM feishu_posts")).toEqual(before);
    db.run("INSERT INTO feishu_posts VALUES ('router_settings', 1, 0, 'oc_router', 'om_rs1', 'card_rs1', 0, 'final', NULL, 20)");
    expect(() => db.run("INSERT INTO feishu_posts VALUES ('bogus_kind', 1, 0, 'oc_router', 'om_x', NULL, 0, 'final', NULL, 20)")).toThrow(/CHECK/);

    const after = db.all("SELECT * FROM feishu_posts ORDER BY ref_kind");
    db.exec("PRAGMA user_version = 39");
    expect(() => migrate(db, migrationsDir)).not.toThrow();
    expect(db.all("SELECT * FROM feishu_posts ORDER BY ref_kind")).toEqual(after);
    expect(db.all("PRAGMA foreign_key_check")).toEqual([]);
  });
});

describe("0041_feishu_router_asks_and_inbound_cursor", () => {
  it("从 0040 升级保留已有数据，支持 router_ask/router_file、feishu_router_events.ask_message_id 触发器与 feishu_inbound_cursors，回退 40 重跑幂等", () => {
    const db = m3Db();
    migrate(db, migrationsUpTo(40));
    db.run("INSERT INTO feishu_chats (chat_id, target, pm_id, name, label, created_at, updated_at) VALUES ('oc_router', 'router', NULL, '总助', '总助', 10, 10)");
    db.run("INSERT INTO feishu_chats (chat_id, target, pm_id, name, label, created_at, updated_at) VALUES ('oc_pm', 'pm', 1, '小林', '小林', 10, 10)");
    db.run(
      "INSERT INTO feishu_chats (chat_id, target, pm_id, name, label, archived_at, created_at, updated_at) VALUES ('oc_archived', 'pm', NULL, '旧群', '旧群', 9, 5, 9)",
    );
    db.run("INSERT INTO feishu_posts VALUES ('router_settings', 1, 0, 'oc_router', 'om_rs1', 'card_rs1', 0, 'final', NULL, 20)");
    const cmdId = Number(
      db.run("INSERT INTO router_commands (client_id, input_text, vendor, status, created_at, updated_at) VALUES ('c1', '进展', 'claude', 'answered', 1, 1)").lastInsertRowid,
    );
    expect(db.all("SELECT command_id FROM feishu_router_events")).toEqual([{ command_id: cmdId }]);

    const beforeMigrateMs = Date.now() - 10;
    expect(migrate(db, migrationsUpTo(41))).toMatchObject({ from: 40, to: 41 });
    const afterMigrateMs = Date.now() + 10;
    const seededCursors = db.all<{ chat_id: string; last_inbound_at: number; last_message_id: string | null }>(
      "SELECT chat_id, last_inbound_at, last_message_id FROM feishu_inbound_cursors ORDER BY chat_id",
    );
    expect(seededCursors.map((r) => r.chat_id)).toEqual(["oc_pm", "oc_router"]);
    for (const row of seededCursors) {
      expect(row.last_inbound_at).toBeGreaterThanOrEqual(beforeMigrateMs);
      expect(row.last_inbound_at).toBeLessThanOrEqual(afterMigrateMs);
      expect(row.last_message_id).toBeNull();
    }

    db.run("INSERT INTO feishu_posts VALUES ('router_ask', 99, 0, 'oc_router', 'om_ra1', 'card_ra1', 0, 'card_pending', NULL, 30)");
    db.run("INSERT INTO feishu_posts VALUES ('router_file', 99, 0, 'oc_router', 'om_rf1', NULL, 0, 'final', 'file_k1', 30)");
    db.run("UPDATE feishu_inbound_cursors SET last_inbound_at = 5000, last_message_id = 'om_in_1', updated_at = 35 WHERE chat_id = 'oc_pm'");

    const gateMsgId = Number(
      db.run(
        `INSERT INTO messages (conversation_id, sender, kind, text, meta, dedupe_key, created_at, updated_at)
         VALUES (1, 'agent', 'text', '请确认', '{"needsUser":true,"gateRef":{"graphId":1,"nodeKey":"s1","checkpoint":true}}', 'ask:g1', 40, 40)`,
      ).lastInsertRowid,
    );
    const blockerMsgId = Number(
      db.run(
        `INSERT INTO messages (conversation_id, sender, kind, text, meta, dedupe_key, created_at, updated_at)
         VALUES (1, 'agent', 'text', '请登录', '{"needsUser":true,"blockerRef":{"blockerId":2}}', 'ask:b2', 41, 41)`,
      ).lastInsertRowid,
    );
    db.run(
      `INSERT INTO messages (conversation_id, sender, kind, text, meta, dedupe_key, created_at, updated_at)
       VALUES (1, 'agent', 'text', '普通提问', '{"needsUser":true,"options":["A","B"]}', 'ask:plain', 42, 42)`,
    );
    expect(db.all("SELECT command_id, ask_message_id FROM feishu_router_events ORDER BY id")).toEqual([
      { command_id: cmdId, ask_message_id: null },
      { command_id: null, ask_message_id: gateMsgId },
      { command_id: null, ask_message_id: blockerMsgId },
    ]);

    const postsAfter = db.all("SELECT * FROM feishu_posts ORDER BY ref_kind, ref_id");
    const eventsAfter = db.all("SELECT * FROM feishu_router_events ORDER BY id");
    const cursorsAfter = db.all("SELECT * FROM feishu_inbound_cursors ORDER BY chat_id");
    db.exec("PRAGMA user_version = 40");
    expect(() => migrate(db, migrationsDir)).not.toThrow();
    expect(db.all("SELECT * FROM feishu_posts ORDER BY ref_kind, ref_id")).toEqual(postsAfter);
    expect(db.all("SELECT * FROM feishu_router_events ORDER BY id")).toEqual(eventsAfter);
    expect(db.all("SELECT * FROM feishu_inbound_cursors ORDER BY chat_id")).toEqual(cursorsAfter);

    db.run("DELETE FROM feishu_chats WHERE chat_id IN ('oc_pm', 'oc_router')");
    expect(db.all("SELECT * FROM feishu_inbound_cursors")).toEqual([]);
    expect(db.all("PRAGMA foreign_key_check")).toEqual([]);
  });
});

describe("0045_project_capability_defaults", () => {
  it("从 0044 升级：建 Project defaults 两张表，已有项目的能力行原样保留，回退 44 重跑幂等", () => {
    const db = m3Db();
    migrate(db, migrationsUpTo(44));
    db.run("INSERT INTO pm_capability_policies (pm_id, kind, base, updated_at) VALUES (1, 'mcp', 'none', 100)");
    db.run("INSERT INTO pm_capability_overrides (pm_id, item_key, enabled, updated_at) VALUES (1, 'skill:aws-auth', 0, 100)");
    const policies = db.all("SELECT * FROM pm_capability_policies");
    const overrides = db.all("SELECT * FROM pm_capability_overrides");

    expect(migrate(db, migrationsUpTo(45))).toMatchObject({ from: 44, to: 45 });
    expect(tableNames(db)).toEqual(expect.arrayContaining(["default_capability_policies", "default_capability_overrides"]));
    expect(db.all("SELECT * FROM default_capability_policies")).toEqual([]);
    expect(db.all("SELECT * FROM pm_capability_policies")).toEqual(policies);
    expect(db.all("SELECT * FROM pm_capability_overrides")).toEqual(overrides);

    db.run("INSERT INTO default_capability_policies (kind, base, updated_at) VALUES ('skill', 'none', 1)");
    db.run("INSERT INTO default_capability_overrides (item_key, enabled, updated_at) VALUES ('mcp:codegraph', 0, 1)");
    expect(() => db.run("INSERT INTO default_capability_policies (kind, base, updated_at) VALUES ('bogus', 'all', 1)")).toThrow(/CHECK/);
    expect(() => db.run("INSERT INTO default_capability_overrides (item_key, enabled, updated_at) VALUES ('mcp:x', 2, 1)")).toThrow(/CHECK/);

    const defaults = db.all("SELECT * FROM default_capability_overrides");
    db.exec("PRAGMA user_version = 44");
    expect(() => migrate(db, migrationsDir)).not.toThrow();
    expect(userVersion(db)).toBe(LATEST_VERSION);
    expect(db.all("SELECT * FROM default_capability_overrides")).toEqual(defaults);
    expect(db.all("PRAGMA foreign_key_check")).toEqual([]);
  });
});

describe("0047_resource_lifecycle", () => {
  it("creates resource_decisions and messages_pm_tools, strips meta.input from tool messages, deletes non-worker session_steps, clears consumed handover blobs, and is idempotent on rerun", () => {
    const db = open();
    expect(migrate(db, migrationsUpTo(46))).toMatchObject({ from: 0, to: 46 });

    db.run("INSERT INTO pms (id, name, mode, persona, vendor, created_at) VALUES (1, 'PM', 'manage_only', '', 'claude', 1)");
    db.run("INSERT INTO conversations (id, kind, pm_id, title, created_at) VALUES (10, 'pm', 1, 'PM', 1)");
    db.run("INSERT INTO conversations (id, kind, pm_id, title, created_at) VALUES (20, 'worker', 1, 'W', 1)");
    db.run(
      `INSERT INTO agent_sessions (id, role, conversation_id, pm_id, vendor, vendor_session_id, cwd, add_dirs, generation, status, created_at, updated_at)
       VALUES (100, 'pm', 10, 1, 'claude', 'pm-1', '/tmp', '[]', 1, 'ended', 1, 1),
              (101, 'pm', 10, 1, 'claude', 'pm-2', '/tmp', '[]', 2, 'idle', 2, 2),
              (102, 'pm', 10, 1, 'claude', 'pm-3', '/tmp', '[]', 3, 'idle', 3, 3),
              (200, 'worker', 20, NULL, 'claude', 'w-1', '/tmp', '[]', 1, 'ended', 1, 1)`,
    );
    db.run(
      `INSERT INTO messages (id, conversation_id, session_id, sender, kind, text, meta, dedupe_key, created_at, updated_at)
       VALUES (1, 10, 100, 'agent', 'tool', 'Write: a.ts', '{"toolUseId":"t1","name":"Write","input":{"content":"huge"}}', 'k1', 1, 1),
              (2, 10, 100, 'agent', 'text', 'hello', '{"input":"keep-on-text"}', 'k2', 2, 2)`,
    );
    db.run(
      `INSERT INTO session_steps (session_id, kind, at, summary)
       VALUES (100, 'tool', 1, 'pm step'),
              (200, 'tool', 2, 'worker step')`,
    );
    db.run("INSERT INTO session_preamble_seen (session_id, seen_at) VALUES (101, 10)");
    db.run(
      `INSERT INTO handovers (id, conversation_id, from_session_id, to_session_id, auto, status, preamble, skills_section, created_at, updated_at)
       VALUES (1, 10, 100, 101, 0, 'switched', 'big-seen-preamble', 'big-seen-skills', 1, 1),
              (2, 10, 101, 102, 0, 'switched', 'unseen-live-preamble', 'unseen-live-skills', 2, 2)`,
    );

    expect(migrate(db, migrationsDir)).toMatchObject({ from: 46, to: LATEST_VERSION });
    expect(tableNames(db)).toContain("resource_decisions");
    expect(
      db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'messages_pm_tools'"),
    ).toHaveLength(1);

    const toolMeta = JSON.parse(db.get<{ meta: string }>("SELECT meta FROM messages WHERE id = 1")!.meta);
    expect(toolMeta).toEqual({ toolUseId: "t1", name: "Write" });
    const textMeta = JSON.parse(db.get<{ meta: string }>("SELECT meta FROM messages WHERE id = 2")!.meta);
    expect(textMeta).toEqual({ input: "keep-on-text" });

    expect(db.all<{ session_id: number }>("SELECT session_id FROM session_steps")).toEqual([{ session_id: 200 }]);

    const h1 = db.get<{ preamble: string | null; skills_section: string | null }>("SELECT preamble, skills_section FROM handovers WHERE id = 1")!;
    const h2 = db.get<{ preamble: string | null; skills_section: string | null }>("SELECT preamble, skills_section FROM handovers WHERE id = 2")!;
    expect(h1).toEqual({ preamble: null, skills_section: null });
    expect(h2).toEqual({ preamble: "unseen-live-preamble", skills_section: "unseen-live-skills" });

    db.run("INSERT INTO resource_decisions (kind, target_key, decision, reason, decided_at) VALUES ('worktree', '/w/1', 'keep', 'uncommitted_changes', 100)");
    expect(() =>
      db.run("INSERT INTO resource_decisions (kind, target_key, decision, reason, decided_at) VALUES ('bogus', '/w/2', 'keep', 'x', 100)"),
    ).toThrow(/CHECK/);

    db.exec("PRAGMA user_version = 46");
    expect(() => migrate(db, migrationsDir)).not.toThrow();
    expect(userVersion(db)).toBe(LATEST_VERSION);
    expect(db.all("PRAGMA foreign_key_check")).toEqual([]);
  });
});

describe("turn state migration", () => {
  it("imports the held draft inside the old wait bounds and drops both source tables", () => {
    const db = m3Db();
    migrate(db, migrationsUpTo(56));
    for (const [id, text] of [[100, "old turn"], [101, "held draft"], [102, "later chat"]] as const) {
      db.run(`INSERT INTO messages (id, conversation_id, session_id, sender, kind, text, dedupe_key, created_at, updated_at)
              VALUES (?, 10, 10, 'agent', 'text', ?, ?, 1000, 1000)`, id, text, `upgrade:reply:${id}`);
    }
    db.run("INSERT INTO worker_background_waits (session_id, turn_start, background, created_at) VALUES (10, 100, 0, 2000)");
    db.run("INSERT INTO worker_background_wait_details (session_id, turn_end, direct_chat) VALUES (10, 101, 1)");
    const messages = db.all("SELECT id, text FROM messages ORDER BY id");

    const check = () => {
      expect(tableNames(db)).not.toContain("worker_background_waits");
      expect(tableNames(db)).not.toContain("worker_background_wait_details");
      expect(db.all(`SELECT b.session_id, b.draft_message_id, b.direct_chat, b.active_count, b.drained_at, t.status, t.reply_message_id
        FROM turn_background_waits b JOIN turns t ON t.id = b.turn_id`)).toEqual([{
        session_id: 10, draft_message_id: 101, direct_chat: 1, active_count: 0, drained_at: 2000, status: "ended", reply_message_id: 101,
      }]);
      expect(db.all("SELECT id, text FROM messages ORDER BY id")).toEqual(messages);
      expect(db.all("PRAGMA foreign_key_check")).toEqual([]);
    };

    migrate(db, migrationsDir);
    check();
    db.exec("PRAGMA user_version = 56");
    migrate(db, migrationsDir);
    check();
  });
});

describe("0069_readonly_detached_worktree", () => {
  it("allows workspace='worktree' with branch=NULL and review_json=NULL when readonly=1, keeps readonly=0 and side_chat constraints, preserves existing rows, and is idempotent on rerun", () => {
    const db = open();
    expect(migrate(db, migrationsUpTo(68))).toMatchObject({ from: 0, to: 68 });

    db.run("INSERT INTO pms (id, name, persona, vendor, created_at) VALUES (1, 'PM', '', 'codex', 1)");
    db.run("INSERT INTO conversations (id, kind, pm_id, title, created_at) VALUES (10, 'pm', 1, 'PM', 1)");
    db.run("INSERT INTO projects (id, pm_id, conversation_id, name, status, created_at, updated_at) VALUES (1, 1, 10, 'Repo', 'active', 1, 1)");
    db.run("INSERT INTO conversations (id, kind, pm_id, project_id, title, created_at) VALUES (20, 'worker', 1, 1, 'W1', 1)");
    db.run("INSERT INTO conversations (id, kind, pm_id, project_id, title, created_at) VALUES (21, 'worker', 1, 1, 'W2', 1)");
    db.run("INSERT INTO conversations (id, kind, pm_id, project_id, title, created_at) VALUES (22, 'worker', 1, 1, 'W3', 1)");
    db.run("INSERT INTO conversations (id, kind, pm_id, title, created_at) VALUES (23, 'worker', 1, 'SC', 1)");
    db.run(
      `INSERT INTO workers (id, pm_id, project_id, pm_conversation_id, worker_conversation_id, title, task, workspace, branch, worktree_path, readonly, status, created_at, updated_at)
       VALUES (1, 1, 1, 10, 20, 'Existing branch worker', 't', 'worktree', 'hub/1-existing', '/wt/1', 0, 'open', 1, 1)`,
    );

    expect(() =>
      db.run(
        `INSERT INTO workers (id, pm_id, project_id, pm_conversation_id, worker_conversation_id, title, task, workspace, branch, worktree_path, readonly, status, created_at, updated_at)
         VALUES (2, 1, 1, 10, 21, 'Detached ro', 't', 'worktree', NULL, '/wt/2', 1, 'open', 1, 1)`,
      ),
    ).toThrow(/CHECK/);

    expect(migrate(db, migrationsDir)).toMatchObject({ from: 68, to: LATEST_VERSION });
    expect(db.get("SELECT id, branch, workspace, readonly FROM workers WHERE id = 1")).toEqual({
      id: 1,
      branch: "hub/1-existing",
      workspace: "worktree",
      readonly: 0,
    });

    db.run(
      `INSERT INTO workers (id, pm_id, project_id, pm_conversation_id, worker_conversation_id, title, task, workspace, branch, worktree_path, readonly, status, created_at, updated_at)
       VALUES (2, 1, 1, 10, 21, 'Detached ro', 't', 'worktree', NULL, '/wt/2', 1, 'open', 1, 1)`,
    );
    expect(db.get("SELECT id, branch, workspace, readonly, review_json FROM workers WHERE id = 2")).toEqual({
      id: 2,
      branch: null,
      workspace: "worktree",
      readonly: 1,
      review_json: null,
    });

    expect(() =>
      db.run(
        `INSERT INTO workers (id, pm_id, project_id, pm_conversation_id, worker_conversation_id, title, task, workspace, branch, worktree_path, readonly, status, created_at, updated_at)
         VALUES (3, 1, 1, 10, 22, 'Writable detached must fail', 't', 'worktree', NULL, '/wt/3', 0, 'open', 1, 1)`,
      ),
    ).toThrow(/CHECK/);

    expect(() =>
      db.run(
        `INSERT INTO workers (id, pm_id, project_id, pm_conversation_id, worker_conversation_id, title, task, kind, workspace, branch, worktree_path, readonly, status, created_at, updated_at)
         VALUES (4, 1, NULL, 10, 23, 'Side chat worktree must fail', 't', 'side_chat', 'worktree', NULL, '/wt/4', 1, 'open', 1, 1)`,
      ),
    ).toThrow(/CHECK/);

    const snapshot = db.all("SELECT id, workspace, branch, readonly, review_json FROM workers ORDER BY id");
    db.exec("PRAGMA user_version = 68");
    expect(() => migrate(db, migrationsDir)).not.toThrow();
    expect(userVersion(db)).toBe(LATEST_VERSION);
    expect(db.all("SELECT id, workspace, branch, readonly, review_json FROM workers ORDER BY id")).toEqual(snapshot);
    expect(db.all("PRAGMA foreign_key_check")).toEqual([]);
  });
});

describe("0072_fallback_vendors", () => {
  it("upgrades from 0071, enforces single-row global default and PM cascade, and reruns idempotently", () => {
    const db = open();
    expect(migrate(db, migrationsUpTo(71))).toMatchObject({ from: 0, to: 71 });
    db.run("INSERT INTO pms (id, name, vendor, created_at) VALUES (1, '小林', 'claude', 100)");

    expect(migrate(db, migrationsDir)).toMatchObject({ from: 71, to: LATEST_VERSION });

    db.run("INSERT INTO fallback_default (id, vendor, updated_at) VALUES (1, 'codex', 200)");
    expect(() => db.run("INSERT INTO fallback_default (id, vendor, updated_at) VALUES (2, 'agy', 200)")).toThrow(/CHECK/);

    db.run("INSERT INTO pm_fallbacks (pm_id, vendor, updated_at) VALUES (1, NULL, 300)");
    expect(db.get("SELECT pm_id, vendor, updated_at FROM pm_fallbacks WHERE pm_id = 1")).toEqual({
      pm_id: 1,
      vendor: null,
      updated_at: 300,
    });

    db.exec("PRAGMA user_version = 71");
    expect(() => migrate(db, migrationsDir)).not.toThrow();
    expect(userVersion(db)).toBe(LATEST_VERSION);
    expect(db.get("SELECT id, vendor, updated_at FROM fallback_default WHERE id = 1")).toEqual({
      id: 1,
      vendor: "codex",
      updated_at: 200,
    });
    expect(db.get("SELECT pm_id, vendor, updated_at FROM pm_fallbacks WHERE pm_id = 1")).toEqual({
      pm_id: 1,
      vendor: null,
      updated_at: 300,
    });

    db.run("DELETE FROM pms WHERE id = 1");
    expect(db.get("SELECT 1 FROM pm_fallbacks WHERE pm_id = 1")).toBeUndefined();
    expect(db.all("PRAGMA foreign_key_check")).toEqual([]);
  });
});
