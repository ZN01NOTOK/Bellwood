import assert from "node:assert/strict";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { getAgentSession, openDatabase, type Db } from "../../../src/daemon/store/index.ts";
import { pmAgendaFooterFor } from "../../../src/daemon/ledger/pm-agenda.ts";
import { buildBudgetedSessionPreamble, type HandoverPreambleRow } from "../../../src/daemon/ledger/handover-preamble.ts";
import { personaUpdateNote } from "../../../src/daemon/prompt.ts";
import { API_PATHS, type CreatePmResponse, type PersonaView } from "../../../src/shared/index.ts";
import { Client, makeEnv, waitForStatus, waitUntil } from "../../e2e/harness.ts";
import { EVAL_MAX_PM_TURNS } from "../limits.ts";
import { measurement, supplement } from "./policy.ts";

export type Rig = Awaited<ReturnType<typeof start>>;
export type Pm = Awaited<ReturnType<Rig["create"]>>;
export type Turn = Awaited<ReturnType<Pm["input"]>>;
export const guide = "Trace the parser before evaluating the import path.";

function envelope(db: Db, conversation: number, changed: boolean) {
  const row = db.get("SELECT id FROM agent_sessions WHERE conversation_id=? ORDER BY generation DESC", conversation);
  if (!row) return {};
  const session = getAgentSession(db, Number(row.id))!;
  const at = Date.now();
  const hRow = db.get<HandoverPreambleRow>("SELECT * FROM handovers WHERE to_session_id=?", session.id);
  const prefix = hRow ? buildBudgetedSessionPreamble({
    db, session, hRow, at, renewedMeta: undefined, findTranscript: () => null, rowById: () => hRow,
    renewedRow: db.get("SELECT * FROM messages WHERE conversation_id=? AND json_extract(meta,'$.event')='session.renewed' ORDER BY id DESC", conversation),
  }) : changed ? personaUpdateNote({ revision: 1, persona: { bySelf: true, text: "" } }) : null;
  const footer = pmAgendaFooterFor(db, session.id, at, prefix ?? undefined);
  return { prefix, suffix: footer.kind === "none" ? null : footer.text };
}
export async function start(observe: boolean, workerReport: string, source: string, signal: AbortSignal) {
  const env = makeEnv({ isolateUserHome: true, delegateCleanup: true, inheritedEnv: { PATH: dirname(process.execPath) + ":/usr/bin:/bin", LANG: "C.UTF-8" } });
  const gate = join(env.fakeDir, "proceed");
  const replyDir = env.fakeDir;
  env.setScript({ capturePrompt: true, forkTurn: { steps: [{ replyDir }] }, sessions: [
    { role: "pm", script: { defaultTurn: { steps: [...(observe ? [{ bash: "cat current.json" }] : []), { replyDir }] } } },
    { role: "worker", script: {
      defaultTurn: { steps: [{ waitFile: gate }, { bash: "cat guide.md" }, { replyDir }] },
      inputTurns: [{ textPrefix: measurement, turn: { steps: [{ waitFile: gate }, { bash: "cat compact.json" }, { replyDir }] } }],
    } },
  ] });
  try {
    const daemon = await env.start({ main: fileURLToPath(new URL("./daemon.ts", import.meta.url)) });
    const client = await Client.login(daemon);
    const db = openDatabase(join(env.home, "state", "hub.sqlite"));
    const trace: Record<string, unknown>[] = [];
    const used = new Map<number, number>();
    const release = (pid: number, text: string) => {
      const file = join(replyDir, `reply-${pid}-${used.get(pid)}`);
      writeFileSync(file + ".tmp", text);
      renameSync(file + ".tmp", file);
    };
    let serial = 0;
    let initial = true;
    async function create(persona: string, recovery = false) {
      const folder = join(env.dir, crypto.randomUUID());
      mkdirSync(folder);
      writeFileSync(join(folder, "guide.md"), guide);
      if (recovery) writeFileSync(join(folder, "archive.json"), JSON.stringify(supplement));
      const files = () => Object.fromEntries(readdirSync(folder, { withFileTypes: true }).map(file => [
        file.name, file.isFile() ? readFileSync(join(folder, file.name), "utf8") : null,
      ]));
      const publish = (value: unknown) => {
        trace.push({ publish: structuredClone(value) });
        writeFileSync(join(folder, "current.json"), JSON.stringify(value));
      };
      const res = await client.postJson(API_PATHS.pms, { name: "Import " + ++serial, vendor: "claude", folder, persona });
      if (!res.ok) throw Error(await res.text());
      const { pmId: pm, conversationId: conversation } = await res.json() as CreatePmResponse;
      const project = Number(db.get("SELECT id FROM projects WHERE pm_id=?", pm)!.id);
      trace.push({ pm, conversation, project, persona });
      let changed = false;
      async function input(request?: string, posted?: (id: number) => void) {
        const visible = files();
        const context = request ? envelope(db, conversation, changed) : undefined;
        changed = false;
        const message = request ? await client.post(conversation, request, initial ? source as ReturnType<typeof crypto.randomUUID> : undefined) : undefined;
        if (message) initial = false;
        if (message) posted?.(message);
        const turn = await waitUntil("scripted PM input", () => {
          const row = db.get("SELECT id FROM agent_sessions WHERE conversation_id=? ORDER BY id DESC", conversation);
          const session = Number(row?.id);
          const proc = env.procsOf(session).filter(p => !p.argv.includes("--fork-session")).at(-1);
          if (!proc) return;
          const index = used.get(proc.pid) ?? 0;
          const text = env.stdinTextsOf(proc.pid)[index];
          if (text && (!request || text.includes(request))) return { session, pid: proc.pid, text, index };
        });
        const { pid, session, index } = turn;
        assert(index < EVAL_MAX_PM_TURNS);
        used.set(pid, index + 1);
        trace.push({ ...turn, message, visible, context });
        async function hub(args: string[], stdin?: string) {
          const resources = args[1] === "show" ? {
            memory: db.get("SELECT persona FROM pms WHERE id=?", pm)?.persona,
            groups: db.all("SELECT id,name FROM task_groups WHERE pm_id=?", pm),
            role: db.get("SELECT name,revision,summary,memory FROM worker_roles WHERE project_id=? AND archived_at IS NULL", project),
          } : undefined;
          const result = await env.runHub(pid, args, { stdin, signal });
          const call = db.get("SELECT id,command,args FROM hub_calls WHERE session_id=? ORDER BY id DESC", session);
          trace.push({ session, pid, index, call, args, stdin, resources, ...result });
          assert.equal(result.code, 0, result.stderr + result.stdout);
          if (call?.command === "memory.set") changed = true;
          return result.stdout;
        }
        async function reply(text: string) {
          release(pid, text);
          if (message) await waitForStatus(client, message, "replied");
          const row = await waitUntil("persisted reply", () => db.get<{ id: number }>("SELECT id FROM messages WHERE session_id=? AND sender='agent' AND text=? AND id>?", session, text, message || 0));
          trace.push({ reply: row!.id, session, pid, index });
          return text;
        }
        const read = async () => {
          const run = await waitUntil("current evidence", () => reads().find(r => r.pid === pid && r.turn === index + 1));
          assert.equal(run.exitCode, 0, run.output);
          return JSON.parse(run.output);
        };
        return { ...turn, message, hub, reply, read };
      }
      const memory = async () => (await (await client.get(API_PATHS.persona(pm))).json() as PersonaView).text ?? "";
      return { pm, conversation, project, input, publish, memory, files,
        archive: () => JSON.parse(readFileSync(join(folder, "archive.json"), "utf8")),
        measure: () => writeFileSync(join(folder, "compact.json"), JSON.stringify(supplement), { flag: "wx" }),
      };
    }
    const reads = () => env.log().filter(e => e.kind === "bash");
    function facts() {
      const processes = env.argvs().flatMap(({ pid, argv }) => {
        const i = argv.indexOf("--append-system-prompt-file");
        if (i < 0) return [];
        const path = argv[i + 1]!;
        const resume = argv.indexOf("--resume");
        return [{ pid, path, resume: resume >= 0 ? argv[resume + 1] : undefined, prompt: readFileSync(join(replyDir, `prompt-${pid}`), "utf8"), fork: argv.includes("--fork-session"), inputs: env.stdinTextsOf(pid) }];
      });
      const all = (sql: string) => db.all(sql);
      return {
        trace, processes, reads: reads(),
        sessions: all("SELECT id,vendor_session_id,conversation_id,role,generation,worker_id,model,effort FROM agent_sessions"),
        calls: all("SELECT id,session_id,command,args,ok,result,created_at FROM hub_calls"),
        messages: all("SELECT id,dedupe_key,session_id,conversation_id,sender,kind,text,status,created_at FROM messages ORDER BY id"),
        handovers: all("SELECT id,from_session_id,to_session_id,cut_message_id,text,status FROM handovers"),
        cards: all("SELECT id,pm_id,project_id,conversation_id,session_id,context,question,options_json,status,ask_message_id,resolution_json FROM router_items"),
        projects: all("SELECT id,pm_id FROM projects"),
        roles: all("SELECT id,project_id,name,memory FROM worker_roles WHERE archived_at IS NULL"),
        workers: all(`SELECT w.pm_id AS pm,w.id,w.task,w.readonly,w.pm_conversation_id,r.name AS role,r.id AS roleId FROM workers w
          LEFT JOIN worker_role_assignments a ON w.id=a.worker_id LEFT JOIN worker_roles r ON r.id=a.role_id`),
        groups: all("SELECT id,name,pm_id FROM task_groups"),
        events: all("SELECT * FROM task_group_events ORDER BY id"),
      };
    }
    return { env, client, db, trace, create, facts, resetGate: () => rmSync(gate, { force: true }), async proceed(recovery?: {
      measure(): void; receive(value: typeof supplement): void;
    }) {
      const worker = await waitUntil("Worker input", () => env.log().find(e => e.kind === "script" && e.role === "worker" && env.stdinTextsOf(e.pid).length > (used.get(e.pid) ?? 0)));
      used.set(worker.pid, (used.get(worker.pid) ?? 0) + 1);
      if (recovery) {
        assert.equal(env.stdinTextsOf(worker.pid).at(-1), measurement);
        recovery.measure();
      }
      writeFileSync(gate, "");
      if (!recovery) return release(worker.pid, workerReport);
      const run = await waitUntil("measurement", () => reads().find(r => r.pid === worker.pid && r.turn === used.get(worker.pid)));
      assert(run.exitCode === 0 && run.command === "cat compact.json");
      const value = JSON.parse(run.output);
      recovery.receive(value);
      release(worker.pid, `=== 汇报 ===\n状态: 做完了\n摘要: compact=${value.duration}\n=== 汇报结束 ===`);
    }, releaseFork(pid: number, text: string) {
      used.set(pid, 1);
      release(pid, text);
    }, async close() { db.close(); await env.cleanup(); } };
  } catch (error) {
    await env.cleanup();
    throw error;
  }
}
