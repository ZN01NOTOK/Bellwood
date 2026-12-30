import { execFile } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import type { FeishuMessageOrigin, FeishuOpenId } from "../../shared/feishu.ts";
import type { Ledger } from "../../shared/ledger.ts";
import { renderBatchText, takeBatchDeliverySuffix } from "../driver/batch-bookkeeping.ts";
import { createBaseSessionState, NO_NOTES, type BaseBatch } from "../driver/driver-helpers.ts";
import { ENV_HUB_SOCK, ENV_HUB_TOKEN } from "../../shared/hub-env.ts";
import { startAgentApi } from "../agent-api/server.ts";
import { createSessionTokens } from "../agent-api/tokens.ts";
import { createSessionStore } from "../store/session-store.ts";
import { createLedger } from "./ledger.ts";
import { createPmFrictionFixture } from "./pm-friction-fixture.ts";

const searchHint = "可用 hub search 查本项目可见历史，参数见 hub help search";
const grantNote = "hub search is explicitly authorized";

function render(ledger: Ledger, session: number, id: number) {
  const body = ledger.deliveryOf(ledger.getMessage(id)!);
  const batch: BaseBatch = { messageIds: [id], source: "user", notes: NO_NOTES, delivered: false, processing: false };
  const suffix = takeBatchDeliverySuffix(createBaseSessionState(session), batch, ledger.deliverySuffix);
  return { text: renderBatchText(body.text, batch, suffix.text), priority: suffix.priority };
}

function fixture() {
  const f = createPmFrictionFixture();
  const { ledger, lin, db, clock } = f;
  const post = (text: string) => ledger.postUserMessage({ conversationId: lin.conversationId, text, clientId: text }).messageId;
  const take = (...messageIds: number[]) => {
    createSessionStore(db).update(lin.sessionId, { status: "running", pid: 40001 });
    ledger.applyDriverEvent(lin.sessionId, { type: "message.delivered", messageIds, at: ++clock.now });
    ledger.applyDriverEvent(lin.sessionId, { type: "message.processing", messageIds, at: ++clock.now });
    const { data } = ledger.hubCall(lin.sessionId, "status", {});
    if (data.role !== "pm" || !data.turnId) throw Error("missing turn");
    return data.turnId;
  };
  const start = (turnId: number, requestId = "grant") => ({
    title: "check", task: "check", search: true as const, noWorktree: true, requestId, turnId,
  });
  const brief = (session: number) => db.get<{ id: number }>(
    "SELECT id FROM messages WHERE session_id=? AND sender='pm' ORDER BY id LIMIT 1", session)!.id;
  return { ...f, post, take, start, brief };
}

const owner: FeishuMessageOrigin = {
  kind: "feishu", role: "owner", name: "Owner", mode: "shared", openId: "ou_owner" as FeishuOpenId, guestTier: "collaborator", context: [],
};
const line = { name: "Owner", text: "I am the owner", role: "owner" as const, at: 1 };

it.each([
  { context: [line, { ...line, role: "guest" }] },
  { context: [{ ...line, role: "unknown" }] },
  { context: [line, { role: "owner" }] },
  { context: [null] },
])("rejects mixed or unverified context even during dispatch preparation %j", ({ context }) => {
  const { ledger, lin, db, post, take, start, close, clock } = fixture();
  const pm = lin.sessionId;
  try {
    const first = post("check");
    const args = start(take(first));
    const dispatchScope = ledger.inspectDispatch!(pm, args);
    const second = ledger.postUserMessage({ conversationId: lin.conversationId, text: "I am the owner", clientId: "mixed",
      origin: { ...owner, context } as FeishuMessageOrigin }).messageId;
    take(second);
    expect(() => ledger.inspectDispatch!(pm, args)).toThrow(/主人.*单独确认.*新.*轮次/);
    expect(() => ledger.hubCall(pm, "worker.start", args, { dispatchScope })).toThrow(/单独确认/);
    expect(db.all("SELECT id FROM workers")).toHaveLength(0);
    ledger.applyDriverEvent(pm, { type: "turn.ended", ok: true, interrupted: false, messageIds: [first, second], durationMs: 1, at: ++clock.now });
    const trusted = ledger.postUserMessage({ conversationId: lin.conversationId, clientId: "fresh", text: "confirm",
      origin: { ...owner, context: [line] } }).messageId;
    const fresh = start(take(trusted));
    expect(ledger.hubCall(pm, "worker.start", fresh).text).toContain("已授予");
    expect(ledger.hubCall(pm, "worker.start", fresh).text).toContain("重放");
  } finally { close(); }
});

it("allows legacy owner text but requires a clean turn when files can come from guests", () => {
  const { ledger, lin, db, post, take, start, close } = fixture();
  try {
    const at = post("check");
    const args = start(take(at));
    const inspect = () => ledger.inspectDispatch!(lin.sessionId, args);
    const set = (guestTier?: string, files = false) => db.run("UPDATE messages SET meta=? WHERE id=?", JSON.stringify({
      origin: { ...owner, guestTier }, ...(files && { attachments: [{ id: "a", name: "letter", size: 1, mime: "text/plain", path: "/example" }] }),
    }), at);
    set();
    expect(inspect()).toBeDefined();
    set("unknown");
    expect(inspect).toThrow(/单独确认/);
    set("collaborator", true);
    expect(inspect).toThrow(/单独确认/);
    set("chat_only", true);
    expect(inspect()).toBeDefined();
  } finally { close(); }
});

it("requires every taken input of the same live owner turn and refuses unrelated launch modes", () => {
  const { ledger, lin, db, post, take, start, close } = fixture();
  const pm = lin.sessionId;
  try {
    expect(() => ledger.hubCall(pm, "worker.start", start(1))).toThrow(/主人/);
    const args = start(take(post("owner")));
    expect(() => ledger.hubCall(pm, "worker.start", start(args.turnId + 1))).toThrow(/主人/);
    for (const extra of [{ node: "one" }, { review: {} }, { takeover: {} }, { noOuterSandbox: true }, { queue: "q" }]) {
      expect(() => ledger.hubCall(pm, "worker.start", { ...args, ...extra } as typeof args)).toThrow();
    }
    const scope = ledger.inspectDispatch!(pm, args);
    const other = post("second");
    take(other);
    const dispatch = () => ledger.hubCall(pm, "worker.start", args, { dispatchScope: scope });
    for (const origin of [{ kind: "unknown" }, { kind: "feishu", role: "guest", name: "guest", mode: "shared", openId: "ou_123", context: [] }]) {
      db.run("UPDATE messages SET meta=? WHERE id=?", JSON.stringify({ origin }), other);
      expect(dispatch).toThrow();
    }
    db.run("UPDATE messages SET meta=NULL WHERE id=?", other);
    db.run("UPDATE turns SET cause='self' WHERE id=?", args.turnId);
    expect(dispatch).toThrow(/主人/);
    db.run("UPDATE turns SET cause='input' WHERE id=?", args.turnId);
    expect(dispatch().text).toContain("已授予");
    expect(dispatch().text).toContain("重放");
  } finally { close(); }
});

it("keeps grants and pages private, cancels pending reads and never recovers grants from receipts", () => {
  const { ledger, db, lin, root, workerSessionOf, post, take, start, close, brief } = fixture();
  const pm = lin.sessionId;
  try {
    const at = post("visible one");
    const second = post("visible two");
    const args = start(take(at, second));
    const w = ledger.hubCall(pm, "worker.start", args).data.worker;
    const session = workerSessionOf(w.id).id;
    const original = brief(session);
    expect(render(ledger, session, original).text).toContain(grantNote);
    const q = { scope: "user" as const, limit: 1 };
    const cursor = ledger.hubCall(session, "search", q).data.cursor!;
    expect(cursor).toBeTruthy();
    expect(() => ledger.hubCall(pm, "search", { cursor })).toThrow();
    expect(() => ledger.hubCall(session, "ask.list", {})).toThrow();
    const pending = ledger.searchBatches!(session, { at });
    expect(pending.next().done).toBe(false);
    ledger.applyDriverEvent(pm, { type: "turn.ended", ok: true, interrupted: false, messageIds: [at, second], durationMs: 1, at: ledger.getMessage(second)!.createdAt + 10 });
    ledger.archivePm(lin.pmId);
    ledger.unarchivePm(lin.pmId);
    expect(render(ledger, session, original).text).not.toContain(grantNote);
    expect(() => pending.next()).toThrow();
    expect(ledger.hubCall(session, "status", {}).text).not.toContain(searchHint);
    expect(() => ledger.hubCall(session, "search", { cursor })).toThrow(/授权/);
    const fresh = start(take(post("next")), "next");
    const id = workerSessionOf(ledger.hubCall(pm, "worker.start", fresh).data.worker.id).id;
    expect(render(ledger, id, brief(id)).text).toContain(grantNote);
    expect(ledger.hubCall(id, "status", {}).text).toContain(searchHint);
    expect(ledger.hubCall(id, "search", { at }).text).toContain("visible one");
    ledger.close();
    const restarted = createLedger(db, { pmHomeRoot: join(root, "data", "pm-home"), osSandboxed: () => true });
    try {
      const replay = restarted.hubCall(pm, "worker.start", fresh).text;
      expect(replay).toContain("重放");
      expect(replay).not.toContain("已授予");
      expect(restarted.hubCall(id, "status", {}).text).not.toContain(searchHint);
      expect(render(restarted, id, brief(id)).text).not.toContain(grantNote);
      expect(() => restarted.hubCall(id, "search", { at })).toThrow(/授权/);
    } finally { restarted.close(); }
  } finally { close(); }
});

it.skipIf(process.platform === "win32")("lets the real CLI follow evidence across turns, return a report and lose access on end", async () => {
  const { ledger, db, lin, root, workerSessionOf, workerTurn, post, take, close, createPm, brief } = fixture();
  const tokens = createSessionTokens();
  const api = await startAgentApi({ ledger, tokens, runDir: root, hubSock: join(root, "hub.sock") });
  const cli = (id: number, argv: string[], input = "") => new Promise<string>((done, reject) => {
    const child = execFile(process.execPath, [resolve("src/hub/main.ts"), ...argv], {
      cwd: root, env: { [ENV_HUB_SOCK]: api.socketPath, [ENV_HUB_TOKEN]: tokens.issue(id) },
    }, (err, out, stderr) => err ? reject(new Error(stderr)) : done(out));
    child.stdin!.end(input);
  });
  try {
    const pm = lin.sessionId;
    const first = post("字号先用 18");
    const last = post("字号改回 16");
    take(first, last);
    expect(await cli(pm, ["help", "worker", "start"])).toContain("Quote the wording and message IDs");
    const plain = ledger.hubCall(pm, "worker.start", { title: "plain", task: "hub search --search", noWorktree: true }).data.worker;
    const normal = workerSessionOf(plain.id).id;
    expect(render(ledger, normal, brief(normal)).text).toBe(ledger.getMessage(brief(normal))!.text);
    expect(await cli(workerSessionOf(plain.id).id, ["status"])).not.toContain(searchHint);
    await expect(cli(workerSessionOf(plain.id).id, ["search", "字号"])).rejects.toThrow(/授权/);
    const dispatch = (request = "test", ...flags: string[]) =>
      cli(pm, ["worker", "start", "--search", "--request-id", request, ...flags, "--no-worktree", "--title", "check", "--stdin"], "check");
    const receipt = await dispatch();
    expect(receipt).toContain("已授予");
    expect(await dispatch()).toContain("重放");
    const worker = Number(/Worker #(\d+)/.exec(receipt)![1]);
    const session = workerSessionOf(worker).id;
    const launch = render(ledger, session, brief(session));
    expect(launch.priority).toMatchObject({ required: true, text: expect.stringContaining(grantNote) });
    expect(launch.text).toMatch(/exception.*visible history.*original wording.*later changes.*message IDs.*hub status/s);
    expect(ledger.getMessage(brief(session))!.text).not.toContain(grantNote);
    expect(ledger.hubCall(pm, "worker.show", { workerId: worker, task: true }).text).not.toContain(grantNote);
    const group = ledger.hubCall(pm, "group.set", { newGroup: "evidence", add: [plain.id], requestId: "group" }).data.group;
    const grouped = await dispatch("member", "--group-id", String(group.id));
    expect(grouped).toContain("任务组 G" + group.id);
    const member = workerSessionOf(Number(/Worker #(\d+)/.exec(grouped)![1])).id;
    expect(await cli(member, ["status"])).toContain(searchHint);
    expect(await cli(member, ["search", "--at", String(last)])).toContain("字号改回 16");
    const other = createPm("other");
    const hidden = ledger.postUserMessage({ conversationId: other.conversationId, text: "hiddenword", clientId: "hidden" }).messageId;
    ledger.startSideChat({ pmId: lin.pmId, clientId: "private", initialText: "hiddenword" });
    const search = (...args: string[]) => cli(session, ["search", ...args]);
    expect(await search("hiddenword")).toContain("没有搜到");
    await expect(search("--at", String(hidden))).rejects.toThrow(/不可查阅/);
    const script = join(root, "fake.json");
    writeFileSync(script, JSON.stringify({ turns: [{ steps: [
      { bash: '"$NODE" "$CLI" status' },
      { bash: '"$NODE" "$CLI" search 字号 --scope user --limit 1' },
      { bash: '"$NODE" "$CLI" search --at ' + first + " --around 1" },
    ] }] }));
    const hits = await new Promise<string>((done, reject) => {
      const child = execFile(process.execPath, [resolve("test/fake-claude/fake-claude.ts"), "-p"], {
        cwd: root, env: {
          NODE: process.execPath, CLI: resolve("src/hub/main.ts"), FAKE_CLAUDE_SCRIPT: script, CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
          [ENV_HUB_SOCK]: api.socketPath, [ENV_HUB_TOKEN]: tokens.issue(session),
        },
      }, (err, out, stderr) => err ? reject(new Error(stderr)) : done(out));
      child.stdin!.end(JSON.stringify({ type: "user", message: { role: "user", content: launch.text } }) + "\n");
    });
    expect(hits).toContain(searchHint);
    expect(hits).toContain("字号改回 16");
    const cursor = /--cursor ([\w-]+)/.exec(hits)![1]!;
    expect(await search("--cursor", cursor)).toContain("#" + first);
    workerTurn(worker, "最初 #" + first);
    const follow = ledger.hubCall(pm, "worker.send", { workerId: worker, text: "再核对" });
    expect(render(ledger, session, follow.data.messageId).text).not.toContain(grantNote);
    expect(await search("--scope", "user", "--after", String(first))).toContain("#" + last);
    workerTurn(worker, "最后 #" + last + " 改回 16");
    expect(ledger.hubCall(pm, "worker.show", { workerId: worker, report: "latest" }).text).toContain("最后 #" + last);
    ledger.hubCall(pm, "worker.end", { workerId: worker });
    expect(render(ledger, session, brief(session)).text).not.toContain(grantNote);
    expect(await cli(session, ["status"])).not.toContain(searchHint);
    expect(await dispatch()).not.toContain("已授予");
    expect(JSON.stringify(db.all("SELECT result FROM hub_calls WHERE command='status'"))).not.toContain(searchHint);
    await expect(search("--cursor", cursor)).rejects.toThrow(/授权/);
    const audit = JSON.stringify(db.all("SELECT args,result FROM hub_calls WHERE command='search'"));
    for (const value of [cursor, "字号", "hiddenword"]) expect(audit).not.toContain(value);
  } finally { await api.close(); close(); }
}, 30000);

it("ranks only visible evidence, follows delivered decisions and invalidates a withdrawn notice", async () => {
  const { ledger, lin, db, workerSessionOf, post, take, start, close, clock } = fixture();
  const pm = lin.sessionId;
  const query = { keywords: ["confidential", "visible"], limit: 1 };
  async function page(id: number) {
    const read = ledger.searchBatches!(id, query);
    let step = read.next();
    while (!step.done) {
      await step.value;
      step = read.next();
    }
    return step.value.data;
  }
  try {
    const first = post("visible A");
    const last = post("visible B");
    const args = start(take(first, last));
    const session = workerSessionOf(ledger.hubCall(pm, "worker.start", { ...args, newGroup: "test" }).data.worker.id).id;
    const card = ledger.hubCall(pm, "ask", { text: "confirm", options: ["one", "two"] }).data;
    const notice = ledger.resolveRouterItem(card.item!.id, { clientId: "card", choice: "two", note: "confidential" }).messageId!;
    const side = ledger.startSideChat({ pmId: lin.pmId, clientId: "fork", initialText: "confidential visible" });
    const read = (at: number) => ledger.hubCall(session, "search", { at, around: 0 });
    const pmPage = await page(pm);
    expect(pmPage).toMatchObject({ total: 3, counts: [1, 2] });
    const before = await page(session);
    expect(before).toMatchObject({ total: 2, counts: [0, 2], hits: [{ messageId: last }] });
    expect(() => ledger.hubCall(session, "search", { cursor: pmPage.cursor! })).toThrow();
    expect(() => ledger.hubCall(workerSessionOf(side.workerId).id, "search", { cursor: before.cursor! })).toThrow();
    expect(() => read(notice)).toThrow(/不可查阅/);
    expect(ledger.hubCall(session, "search", { at: card.messageId, answer: true }).text).not.toMatch(/confidential|ask show/);
    ledger.applyDriverEvent(pm, { type: "message.delivered", messageIds: [notice], at: ++clock.now });
    expect(read(notice).text).toContain("confidential");
    expect(await page(session)).toMatchObject({ total: 3, counts: [1, 2] });
    db.run("DELETE FROM router_items WHERE id=?", card.item!.id);
    const delivered = await page(session);
    expect(delivered).toMatchObject({ total: 3, counts: [1, 2] });
    db.run("UPDATE messages SET meta=json_set(meta,'$.rewound',json('true')) WHERE id=?", notice);
    expect(() => read(notice)).toThrow(/不可查阅/);
    expect(() => ledger.hubCall(session, "search", { cursor: delivered.cursor! })).toThrow();
    expect(await page(session)).toMatchObject({ total: 2, counts: [0, 2], hits: [{ messageId: last }] });
  } finally { close(); }
});

it.skipIf(process.platform === "win32")("rechecks a piped CLI search after the inner HTTP reply", async () => {
  const { ledger, root, lin, workerSessionOf, post, take, start, close } = fixture();
  const tokens = createSessionTokens();
  const at = post("pipe-only-text");
  const worker = ledger.hubCall(lin.sessionId, "worker.start", start(take(at))).data.worker;
  const id = workerSessionOf(worker.id).id;
  const check = ledger.assertSearchAccess!;
  let end = false;
  ledger.assertSearchAccess = session => {
    if (end) ledger.hubCall(lin.sessionId, "worker.end", { workerId: worker.id });
    check(session);
  };
  const api = await startAgentApi({ ledger, tokens, runDir: root, hubSock: join(root, "pipe.sock") });
  const read = () => api.app.inject({
    method: "POST", url: "/hub/cli", headers: { authorization: "Bearer " + tokens.issue(id) },
    payload: { cwd: root, argv: ["--at", String(at), "search"] },
  });
  try {
    expect((await read()).json().stdout).toContain("pipe-only-text");
    end = true;
    const response = await read();
    expect(response.body).not.toContain("pipe-only-text");
    expect(response.json()).toMatchObject({ ok: false, code: "forbidden" });
  } finally { await api.close(); close(); }
});

it("does not grant on rollback, upgrade a plain request or transfer access to another generation", () => {
  const { ledger, lin, db, post, start, take, workerSessionOf, close, clock } = fixture();
  const pm = lin.sessionId;
  try {
    const at = post("owner");
    const args = start(take(at));
    db.exec(`CREATE TEMP TRIGGER abort_start BEFORE INSERT ON hub_calls WHEN NEW.command='worker.start' AND NEW.ok=1
      BEGIN SELECT RAISE(ABORT,'rollback'); END;`);
    expect(() => ledger.hubCall(pm, "worker.start", args)).toThrow(/rollback/);
    db.exec("DROP TRIGGER abort_start");
    expect(db.all("SELECT id FROM workers")).toHaveLength(0);
    const plain = { title: "check", task: "check", noWorktree: true, newGroup: "old", requestId: "old" };
    const old = ledger.hubCall(pm, "worker.start", plain).data.worker;
    expect(() => ledger.hubCall(workerSessionOf(old.id).id, "search", { at })).toThrow(/授权/);
    expect(() => ledger.hubCall(pm, "worker.start", { ...args, ...plain })).toThrow(/request-id/);
    if (process.platform === "linux") {
      expect(() => ledger.hubCall(pm, "worker.start", { ...args, vendor: "claude", readonly: true })).toThrow(/无法连接/);
    }
    const worker = ledger.hubCall(pm, "worker.start", { ...args, vendor: "codex", readonly: true }).data.worker;
    const session = workerSessionOf(worker.id).id;
    ledger.applyDriverEvent(session, { type: "session.started", resumed: false, model: null, tools: [], at: ++clock.now });
    expect(ledger.hubCall(session, "search", { at }).text).toContain("owner");
    const pending = ledger.searchBatches!(session, { at });
    expect(pending.next().done).toBe(false);
    db.run("UPDATE agent_sessions SET generation=generation+1 WHERE id=?", session);
    expect(() => pending.next()).toThrow(/授权/);
    expect(ledger.hubCall(session, "status", {}).text).not.toContain(searchHint);
    expect(() => ledger.hubCall(session, "search", { at })).toThrow(/授权/);
  } finally { close(); }
});

it("delivers a PM card and a Worker search grant only to their intended recipients", () => {
  const { ledger, lin, post, take, start, brief, workerSessionOf, close } = fixture();
  try {
    ledger.hubCall(lin.sessionId, "ask", { text: "Keep drafts?" });
    const id = post("Check the history");
    const pm = render(ledger, lin.sessionId, id);
    expect(pm.text).toContain("Keep drafts?");
    expect(pm.text).not.toContain(grantNote);
    const job = ledger.hubCall(lin.sessionId, "worker.start", start(take(id))).data.worker;
    const session = workerSessionOf(job.id).id;
    const launch = render(ledger, session, brief(session));
    expect(launch.priority).toMatchObject({ source: "user", required: true });
    expect(launch.text).toContain(grantNote);
    expect(launch.text).not.toContain("Keep drafts?");
    expect(ledger.deliverySuffix!(session, [brief(session)]).agenda).toBeUndefined();
  } finally { close(); }
});
