import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { parseCommand } from "../../hub/parse.ts";
import { API_PATHS, type MessagesPage, type StateSnapshot, type WsServerMessage } from "../../shared/api.ts";
import { encodeChangeStreamQuery } from "../../shared/change-stream.ts";
import type { DriverEvent } from "../../shared/driver.ts";
import { WORKER_ROLE_NAME_MAX_CHARS } from "../../shared/limits.ts";
import { REPORT_END, REPORT_START } from "../../shared/worker.ts";
import { defaultExtractAcpToolUse } from "../../vendors/_common/acp/protocol.ts";
import { parseAssistant, parseToolResults } from "../../vendors/claude/protocol.ts";
import { parseCodexToolStarted } from "../../vendors/codex/protocol.ts";
import { normalizeBackgroundTasks } from "../driver/background-tasks.ts";
import { workerOpsFixture } from "../ledger/test-helpers.ts";
import { summarizeToolCall } from "../ledger/tool-summary.ts";
import { createUiServer } from "./server.ts";
import { loginCookie } from "./test-login.ts";

const marker = "CHECK_981_MARKER";
const check = `echo ${marker}`;
const command = `hub trigger <note add --name rule --event report --check "${check}" --stdin`;
const visible = "git diff --check";
const dialogue = "I will check the trigger after review.";

function registration(cwd: string) {
  const input = { name: "rule", body: "Inspect", event: { kind: "report", check } } as const;
  if (process.platform === "win32") return input;
  writeFileSync(join(cwd, "note"), input.body);
  const script = `hub() { printf '%s\\n' "$@"; cat; }\n${command}`;
  const args = execFileSync("/bin/sh", ["-c", script], { cwd, encoding: "utf8" }).split("\n");
  const body = args.pop();
  const parsed = parseCommand(args, {}, cwd);
  expect(parsed).toMatchObject({ command: "trigger.add", textSource: { kind: "stdin" }, textField: "body" });
  expect({ ...parsed.body, body }).toEqual(input);
  return input;
}

function emitTools(f: ReturnType<typeof workerOpsFixture>) {
  const at = f.now();
  const emit = (event: DriverEvent) => f.ledger.applyDriverEvent(f.pm.sessionId, event);
  emit({ type: "session.started", resumed: false, model: null, tools: [], at });
  emit({ type: "turn.started", at });
  emit({ type: "agent.text", uuid: "dialogue", text: dialogue, at });
  const part = { type: "tool_use", id: "a", name: "Bash", input: { command } };
  const [tool] = parseAssistant({ uuid: "a", message: { content: [part] } }, "", at);
  emit(tool!);
  expect(tool).toMatchObject({ input: { command } });
  const content = [{ type: "tool_result", tool_use_id: "a", content: "OUTPUT_981_MARKER", is_error: true }];
  const result = parseToolResults({ message: { content } }, at)!;
  expect(result.outputs?.a).toBe(content[0]!.content);
  emit(result);
  const edit = `& 'C:\\tools\\hub.exe' trigger edit 1 --event report --check='echo ${marker}'`;
  emit(parseCodexToolStarted({ id: "b", type: "commandExecution", command: edit }, at)!);
  const acp = defaultExtractAcpToolUse({ toolCallId: "c", title: command, rawInput: { CommandLine: edit } });
  emit({ type: "agent.tool_preview", toolUseId: "c", ...acp, at });
  emit({ type: "agent.tool", toolUseId: "c", uuid: "c", ...acp, at });
  emit({ type: "agent.tool", toolUseId: "d", uuid: "d", name: "bash", input: { command: visible }, at });
}

async function verifyLaunch(f: ReturnType<typeof workerOpsFixture>) {
  const launches: { command: string; input: string }[] = [];
  f.ledger.triggerChecks.install(async ({ command, input }) => {
    launches.push({ command, input });
    return { result: "no_match" };
  });
  f.hub("trigger.add", registration(f.root));
  const role = "𠮷".repeat(WORKER_ROLE_NAME_MAX_CHARS);
  f.ledger.setWorkerRole({ kind: "user" }, f.project.id, role, { text: "- [rule] Check", summary: "Check", reason: "Test" });
  const { id } = f.hub("worker.start", { title: "Example", task: "Inspect", noWorktree: true, role }).data.worker;
  f.begin(id);
  f.emit(id, { type: "agent.text", uuid: "report", at: f.now(), text: `${REPORT_START}\n状态: 做完了\n摘要: OK\n${REPORT_END}` });
  f.end(id);
  await expect.poll(() => launches.length).toBe(1);
  expect(launches[0]!.command).toBe(check);
  expect(JSON.parse(launches[0]!.input)).toMatchObject({ event: { role }, history: { items: [{ role }] } });
}

it("keeps PM tool messages, live steps and turn history private through HTTP and WS replay", async () => {
  const f = workerOpsFixture({ readonlyKernelSandboxed: () => true });
  const options = { token: "trigger-test-token", port: 4319 };
  const host = "127.0.0.1:" + options.port;
  const app = createUiServer({ ...options, ledger: f.ledger, staticDir: f.root, uploadsDir: join(f.root, "uploads"), sentFilesDir: join(f.root, "sent") });
  const sockets: { terminate(): void }[] = [];
  try {
    const headers = { host, origin: "http://" + host, cookie: await loginCookie(app, options) };
    const get = async <T>(url: string) => {
      const res = await app.inject({ url, headers });
      expect(res.statusCode).toBe(200);
      return res.json<T>();
    };
    const connect = async (query: string) => {
      const messages: WsServerMessage[] = [];
      sockets.push(await app.injectWS(API_PATHS.ws + query, { headers }, {
        onInit: socket => socket.on("message", data => messages.push(JSON.parse(String(data)))),
      }));
      return messages;
    };
    const cursor = await get<StateSnapshot>(API_PATHS.state);
    const live = await connect("");
    emitTools(f);
    await verifyLaunch(f);
    const snapshot = await get<StateSnapshot>(API_PATHS.state);
    const page = await get<MessagesPage>(API_PATHS.messages(f.pm.conversation.id) + "?before=999999");
    const replay = await connect(encodeChangeStreamQuery({ bootId: cursor.bootId!, seq: cursor.seq }));
    for (const frames of [live, replay]) {
      await expect.poll(() => frames.filter(m => m.type === "message.created" && m.data.message.kind === "tool").length).toBe(4);
      expect(frames.some(m => m.type === "session.status" && m.data.session.step?.type === "tool_use")).toBe(true);
      expect(frames.some(m => m.type === "trigger.updated")).toBe(true);
    }
    for (const data of [live, replay, page, snapshot]) expect(JSON.stringify(data)).toContain(dialogue);
    const messages = f.db.all("SELECT text, meta FROM messages WHERE kind = 'tool'");
    const turns = f.db.all("SELECT name, summary, status FROM turn_tools");
    expect(messages).toHaveLength(4);
    expect(turns).toHaveLength(4);
    expect(turns).toContainEqual(expect.objectContaining({ name: "Bash", status: "done" }));
    for (const [path, data] of Object.entries({ messages, turns, live, replay, page, snapshot })) {
      const text = JSON.stringify(data);
      expect.soft(text.includes(visible), path).toBe(true);
      expect.soft(text.includes(marker), path).toBe(false);
      expect.soft(text.includes("OUTPUT_981_MARKER"), path).toBe(false);
    }
  } finally {
    for (const socket of sockets) socket.terminate();
    await app.close();
    await f.ledger.triggerChecks.stop();
    await f.close();
  }
});

it("hides check arguments in plain summaries and background tasks", () => {
  expect.soft(summarizeToolCall("Bash", { command })).not.toContain(marker);
  const tasks = normalizeBackgroundTasks([{ task_id: "bg", command }], new Map(), 1);
  expect(tasks?.get("bg")?.label).not.toContain(marker);
});
