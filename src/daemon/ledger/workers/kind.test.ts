import { afterEach, describe, expect, it } from "vitest";
import type { Db } from "../../store/index.ts";
import { openTestDb } from "../../store/test-helpers.ts";
import { installWorkerKindGuards, isSideChatWorkerRow, sideChatKindOfSession } from "./kind.ts";

let db: Db | undefined;

afterEach(() => {
  db?.close();
  db = undefined;
});

describe("installWorkerKindGuards", () => {
  it("blocks attaching worker_side_chats to a task Worker and blocks mutating workers.kind", () => {
    db = openTestDb();
    installWorkerKindGuards(db);
    const now = 1_700_000_000_000;
    db.run("INSERT INTO pms (id, name, created_at) VALUES (1, 'pm-one', ?)", now);
    db.run("INSERT INTO conversations (id, kind, pm_id, project_id, title, created_at) VALUES (1, 'pm', 1, NULL, 'pm-one', ?)", now);
    db.run("INSERT INTO projects (id, name, pm_id, conversation_id, created_at, updated_at) VALUES (1, 'proj-one', 1, 1, ?, ?)", now, now);
    db.run("INSERT INTO conversations (id, kind, pm_id, project_id, title, created_at) VALUES (2, 'worker', 1, 1, 'task-w', ?)", now);
    db.run("INSERT INTO conversations (id, kind, pm_id, project_id, title, created_at) VALUES (3, 'worker', 1, NULL, 'sc-w', ?)", now);
    db.run(
      `INSERT INTO workers (id, project_id, pm_id, pm_conversation_id, worker_conversation_id, title, task, readonly, workspace, created_at, updated_at, kind)
       VALUES (1, 1, 1, 1, 2, 'task-w', 'work', 0, 'main', ?, ?, 'task')`,
      now, now,
    );
    db.run(
      `INSERT INTO workers (id, project_id, pm_id, pm_conversation_id, worker_conversation_id, title, task, readonly, workspace, created_at, updated_at, kind)
       VALUES (2, NULL, 1, 1, 3, 'sc-w', '', 1, 'main', ?, ?, 'side_chat')`,
      now, now,
    );
    db.run(
      `INSERT INTO agent_sessions (id, role, conversation_id, pm_id, vendor_session_id, cwd, created_at, updated_at)
       VALUES (1, 'pm', 1, 1, 'vs-pm', '.', ?, ?)`,
      now, now,
    );
    db.run(
      `INSERT INTO agent_sessions (id, role, conversation_id, worker_id, vendor_session_id, cwd, created_at, updated_at)
       VALUES (2, 'worker', 2, 1, 'vs-task', '.', ?, ?)`,
      now, now,
    );
    db.run(
      `INSERT INTO agent_sessions (id, role, conversation_id, worker_id, vendor_session_id, cwd, created_at, updated_at)
       VALUES (3, 'worker', 3, 2, 'vs-sc', '.', ?, ?)`,
      now, now,
    );

    expect(() =>
      db!.run(
        `INSERT INTO worker_side_chats (worker_id, pm_id, client_id, source_session_id, fork_cut_message_id, created_at)
         VALUES (1, 1, 'cid-bad', 1, 0, ?)`,
        now,
      ),
    ).toThrow(/side_chat/);

    db.run(
      `INSERT INTO worker_side_chats (worker_id, pm_id, client_id, source_session_id, fork_cut_message_id, created_at)
       VALUES (2, 1, 'cid-ok', 1, 0, ?)`,
      now,
    );

    expect(() => db!.run("UPDATE worker_side_chats SET worker_id = 1 WHERE worker_id = 2")).toThrow(/side_chat/);
    expect(() => db!.run("UPDATE workers SET kind = 'side_chat' WHERE id = 1")).toThrow(/immutable/);
    expect(() => db!.run("UPDATE workers SET kind = 'task' WHERE id = 2")).toThrow(/immutable/);

    expect(isSideChatWorkerRow(db, 1)).toBe(false);
    expect(isSideChatWorkerRow(db, 2)).toBe(true);
    expect(sideChatKindOfSession(db, 2)).toBe("task");
    expect(sideChatKindOfSession(db, 3)).toBe("side_chat");
  });
});
