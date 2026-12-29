import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { activeStop } from "../ledger/manual-stop.ts";
import { openDatabase } from "./db.ts";
import { DEFAULT_MIGRATIONS_DIR, migrate } from "./migrate.ts";
import { writeMigrationManifest } from "./test-helpers.ts";

it("records earlier stops for PMs and open task Workers only, and the documented rollback query lists them", () => {
  const root = mkdtempSync(join(tmpdir(), "bw-stops-upgrade-"));
  const dir = join(root, "migrations");
  const db = openDatabase(join(root, "hub.sqlite"));
  try {
    cpSync(DEFAULT_MIGRATIONS_DIR, dir, { recursive: true });
    for (const file of readdirSync(dir)) if (Number(file.slice(0, 4)) > 93) unlinkSync(join(dir, file));
    writeMigrationManifest(dir);
    migrate(db, dir);
    // 1 stopped PM, 2 idle PM, 3 PM that ran again after a stop, 4 stopped Worker, 5 finished Worker, 6 stopped and ended Worker.
    const last: [number, string, string | null][] = [[1, "pm", "user"], [2, "pm", null], [3, "pm", null], [4, "worker", "user"], [5, "worker", null], [6, "worker", "user"]];
    for (const [id, kind] of last) {
      db.run("INSERT INTO pms(id,name,persona,created_at,vendor) VALUES(?,?,'',1,'claude')", id, `P${id}`);
      db.run("INSERT INTO conversations(id,kind,pm_id,title,created_at) VALUES(?,?,?,'T',1)", id, kind, id);
      db.run("INSERT INTO agent_sessions(id,role,conversation_id,pm_id,vendor_session_id,cwd,created_at,updated_at) VALUES(?,?,?,?,?,'.',1,1)", id, kind, id, id, `v${id}`);
    }
    db.run("INSERT INTO projects(id,name,pm_id,conversation_id,created_at,updated_at) VALUES(1,'Example',1,1,1,1)");
    for (const id of [4, 5, 6]) db.run(`INSERT INTO workers(id,project_id,pm_id,pm_conversation_id,worker_conversation_id,title,task,workspace,status,created_at,updated_at)
      VALUES(?,1,1,1,?,'W','Task','main',?,1,1)`, id, id, id === 6 ? "ended" : "open");
    const turn = (id: number, source: string | null) => db.run(
      "INSERT INTO turns(session_id,conversation_id,cause,status,outcome,stop_source,started_at,ended_at,duration_ms,updated_at) VALUES(?,?,'input','ended',?,?,1,2,1,2)", id, id, source ? "interrupted" : "ok", source);
    turn(3, "user");
    for (const [id, , source] of last) turn(id, source);

    migrate(db);
    expect(last.map(([id]) => activeStop(db, id) !== null)).toEqual([true, false, false, true, false, false]);
    const manual = readFileSync(join(import.meta.dirname, "../../../docs/architecture.md"), "utf8");
    const query = /```sql\n([\s\S]*?)```/u.exec(manual.slice(manual.indexOf("## Stops by hand")))![1]!;
    expect(db.all(query)).toMatchObject([{ conversation_id: 1, worker_id: null }, { conversation_id: 4, worker_id: 4 }]);
    expect(db.all("PRAGMA foreign_key_check")).toEqual([]);
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
