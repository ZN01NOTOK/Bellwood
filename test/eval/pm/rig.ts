import assert from "node:assert/strict";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { DB_BUSY_TIMEOUT_MS } from "../../../src/shared/limits.ts";
import { API_PATHS, type CreatePmResponse, type PersonaView } from "../../../src/shared/index.ts";
import { Client, makeEnv, waitForStatus, waitUntil } from "../../e2e/harness.ts";
import { EVAL_MAX_PM_TURNS } from "../limits.ts";

export type Rig = Awaited<ReturnType<typeof start>>;
export type Pm = Awaited<ReturnType<Rig["create"]>>;
export type Turn = Awaited<ReturnType<Pm["input"]>>;

export async function start(observe: boolean, workerReport: string) {
  const env = makeEnv({ isolateUserHome: true });
  const gate = join(env.fakeDir, "proceed");
  const replyDir = env.fakeDir;
  env.setScript({ capturePrompt: true, sessions: [
    { role: "pm", script: { defaultTurn: { steps: [...(observe ? [{ bash: "cat current.json" }] : []), { replyDir }] } } },
    { role: "worker", script: { defaultTurn: { steps: [{ waitFile: gate }, { bash: "cat guide.md" }, { replyDir }] } } },
  ] });
  try {
    const daemon = await env.start({ main: fileURLToPath(new URL("./daemon.ts", import.meta.url)) });
    const client = await Client.login(daemon);
    const db = new DatabaseSync(join(env.home, "state", "hub.sqlite"), { timeout: DB_BUSY_TIMEOUT_MS });
    const trace: unknown[] = [];
    const used = new Map<number, number>();
    const release = (pid: number, text: string) => {
      const file = join(replyDir, `reply-${pid}-${used.get(pid)}`);
      writeFileSync(file + ".tmp", text);
      renameSync(file + ".tmp", file);
    };
    let serial = 0;
    async function create(persona: string) {
      const folder = join(env.dir, crypto.randomUUID());
      mkdirSync(folder);
      writeFileSync(join(folder, "guide.md"), "Trace the parser before evaluating the import path.");
      const publish = (value: unknown) => {
        trace.push({ publish: structuredClone(value) });
        writeFileSync(join(folder, "current.json"), JSON.stringify(value));
      };
      const res = await client.postJson(API_PATHS.pms, { name: "Import " + ++serial, vendor: "claude", folder, persona });
      if (!res.ok) throw Error(await res.text());
      const { pmId: pm, conversationId: conversation } = await res.json() as CreatePmResponse;
      const project = Number(db.prepare("SELECT id FROM projects WHERE pm_id=?").get(pm)!.id);
      trace.push({ pm, conversation, project, persona });
      async function input(request?: string, posted?: (id: number) => void) {
        const message = request && await client.post(conversation, request);
        if (message) posted?.(message);
        const turn = await waitUntil("scripted PM input", () => {
          const row = db.prepare("SELECT id FROM agent_sessions WHERE conversation_id=? ORDER BY id DESC").get(conversation);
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
        trace.push({ ...turn, message });
        async function hub(args: string[], stdin?: string) {
          const result = await env.runHub(pid, args, { stdin });
          trace.push({ session, args, stdin, ...result });
          assert.equal(result.code, 0, result.stderr + result.stdout);
          return result.stdout;
        }
        async function reply(text: string) {
          release(pid, text);
          if (message) await waitForStatus(client, message, "replied");
          await waitUntil("persisted reply", () => db.prepare("SELECT id FROM messages WHERE session_id=? AND sender='agent' AND text=? AND id>?").get(session, text, message || 0));
          return text;
        }
        const read = async () => {
          const run = await waitUntil("current evidence", () => env.bashRuns().filter(r => r.pid === pid)[index]);
          assert.equal(run.exitCode, 0, run.output);
          return JSON.parse(run.output);
        };
        return { ...turn, message, hub, reply, read };
      }
      const memory = async () => (await (await client.get(API_PATHS.persona(pm))).json() as PersonaView).text ?? "";
      return { pm, conversation, project, input, publish, memory };
    }
    function facts() {
      const processes = env.argvs().flatMap(({ pid, argv }) => {
        const i = argv.indexOf("--append-system-prompt-file");
        if (i < 0) return [];
        const path = argv[i + 1]!;
        return [{ pid, path, prompt: readFileSync(join(replyDir, `prompt-${pid}`), "utf8"), fork: argv.includes("--fork-session"), inputs: env.stdinTextsOf(pid) }];
      });
      const all = (sql: string) => db.prepare(sql).all();
      return {
        trace, processes, reads: env.bashRuns(),
        sessions: all("SELECT id,conversation_id,role,generation,worker_id,model,effort FROM agent_sessions"),
        calls: all("SELECT id,session_id,command,args,ok,created_at FROM hub_calls"),
        messages: all("SELECT id,session_id,conversation_id,sender,kind,text,status,created_at FROM messages ORDER BY id"),
        handovers: all("SELECT id,from_session_id,to_session_id,cut_message_id,text,status FROM handovers"),
        cards: all("SELECT id,pm_id,project_id,session_id,question,options_json,status,ask_message_id,resolution_json FROM router_items"),
        roles: all("SELECT id,project_id,name,memory FROM worker_roles WHERE archived_at IS NULL"),
        workers: all(`SELECT w.pm_id AS pm,w.id,w.task,w.readonly,w.pm_conversation_id,r.name AS role,r.id AS roleId FROM workers w
          LEFT JOIN worker_role_assignments a ON w.id=a.worker_id LEFT JOIN worker_roles r ON r.id=a.role_id`),
        groups: all("SELECT id,name,pm_id FROM task_groups"),
        events: all("SELECT * FROM task_group_events ORDER BY id"),
      };
    }
    return { env, client, db, trace, create, facts, resetGate: () => rmSync(gate, { force: true }), async proceed() {
      const worker = await waitUntil("Worker input", () => env.log().find(e => e.kind === "script" && e.role === "worker" && !used.has(e.pid) && env.stdinTextsOf(e.pid).length));
      used.set(worker.pid, 1);
      release(worker.pid, workerReport);
      writeFileSync(gate, "");
    }, releaseFork(pid: number, text: string) {
      used.set(pid, 1);
      release(pid, text);
    }, async close() { db.close(); await env.cleanup(); } };
  } catch (error) {
    await env.cleanup();
    throw error;
  }
}
