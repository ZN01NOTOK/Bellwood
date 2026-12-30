import { Worker } from "node:worker_threads";
import { expect, it, vi } from "vitest";
import type { HubArgs } from "../../shared/hub.ts";
import { createPmFrictionFixture } from "./pm-friction-fixture.ts";

function fixture() {
  const f = createPmFrictionFixture();
  const { ledger, lin } = f;
  let seq = 0;
  const post = (text: string, pm = lin) => ledger.postUserMessage({
    conversationId: pm.conversationId, clientId: String(++seq), text,
  }).messageId;
  async function search(args: HubArgs<"search">, pm = lin) {
    const gen = ledger.searchBatches!(pm.sessionId, args);
    let step = gen.next();
    while (!step.done) {
      await step.value;
      step = gen.next();
    }
    return step.value.data;
  }
  return { ...f, post, search };
}

it("sends only proven appends and preserves worker ranking and page versions across a cold rebuild", async () => {
  const { post, search, ledger, lin, db, close, clock, createPm } = fixture();
  const send = vi.spyOn(Worker.prototype, "postMessage");
  const sent = () => send.mock.calls.flatMap(([request]) => request.batch ?? []).map(doc => doc.ref.id);
  const reads = vi.spyOn(db, "all");
  const scanned = () => reads.mock.calls.filter(([sql]) => sql.includes("AS decision")).map(args => args.slice(2, 4));
  try {
    const other = createPm("Other");
    post("match elsewhere", other);
    ledger.hubCall(lin.sessionId, "worker.start", { title: "match", task: "matching", noWorktree: true }, {});
    const first = post("match first");
    const args = { keywords: ["match", "runs"] };
    await search(args);
    expect(sent()).toContain(first);
    expect(scanned().length).toBeGreaterThan(0);
    send.mockClear();
    reads.mockClear();
    ledger.applyDriverEvent(lin.sessionId, { type: "agent.tool", name: "read_file", uuid: "tool", toolUseId: "tool", input: {}, at: ++clock.now });
    await search(args);
    expect(sent()).toEqual([]);
    expect(scanned()).toEqual([[first + 1, first + 1]]);
    ledger.applyDriverEvent(lin.sessionId, { type: "agent.text", uuid: "reply", text: "running", at: ++clock.now });
    await search(args);
    const last = post("last match");
    const incremental = await search(args);
    expect(sent()).toEqual([first + 2, last]);
    expect(scanned().at(-1)).toEqual([last, last]);
    expect(incremental).toEqual(ledger.hubCall(lin.sessionId, "search", args).data);
    const page = await search({ ...args, limit: 1 });
    const cursor = { cursor: page.cursor! };
    const second = await search(cursor);
    const [foreign, local] = await Promise.all([search(args, other), search(cursor)]);
    expect(foreign).toMatchObject({ total: 1, hits: [{ snippet: "match elsewhere" }] });
    expect(local).toEqual(second);
    await expect(search(cursor, other)).rejects.toThrow(/续页/);
  } finally { reads.mockRestore(); send.mockRestore(); close(); }
});

it("rejects edits, deletions and replacements hidden among plain inserts", async () => {
  const { post, search, db, close } = fixture();
  try {
    const a = post("match a");
    const b = post("match b");
    const args = { keywords: ["match"], limit: 1 };
    const page = await search(args);
    db.run("UPDATE messages SET text='edited' WHERE id=?", a);
    post("match c");
    expect(await search(args)).toMatchObject({ total: 2 });
    await expect(search({ cursor: page.cursor! })).rejects.toThrow(/变化/);
    db.run("DELETE FROM messages WHERE id=?", b);
    post("match d");
    expect(await search(args)).toMatchObject({ total: 2 });
    db.run(`INSERT OR REPLACE INTO messages(conversation_id,sender,kind,text,dedupe_key,created_at,updated_at)
      SELECT conversation_id,sender,kind,'match replacement',dedupe_key,created_at,updated_at FROM messages WHERE id=?`, a);
    expect(await search({ keywords: ["edited", "match"] })).toMatchObject({ counts: [0, 3] });
  } finally { close(); }
});

it("rechecks old cards after late answers and notification removal, including backdated appends", async () => {
  const { post, search, ledger, lin, db, close, clock } = fixture();
  try {
    const card = ledger.hubCall(lin.sessionId, "ask", { text: "question" }).data;
    post("later");
    const args = { keywords: ["signal"] };
    expect(await search(args)).toMatchObject({ total: 0 });
    const notice = ledger.resolveRouterItem(card.item!.id, { clientId: "reply", note: "signal" }).messageId!;
    ledger.applyDriverEvent(lin.sessionId, { type: "message.delivered", messageIds: [notice], at: ++clock.now });
    expect(await search(args)).toMatchObject({ total: 1, hits: [{ answer: true, label: expect.stringContaining("#" + notice) }] });
    db.run("DELETE FROM messages WHERE id=?", notice);
    const saved = await search(args);
    expect(saved).toMatchObject({ total: 1, hits: [{ answer: true }] });
    expect(await search(args)).toEqual(saved);
    clock.now -= 100;
    post("earlier clock");
    expect(await search(args)).toEqual(ledger.hubCall(lin.sessionId, "search", args).data);
    db.run("UPDATE messages SET status='cancelled' WHERE id=?", card.messageId);
    expect(await search(args)).toMatchObject({ total: 0 });
  } finally { close(); }
});

it("recompiles prepared writes after schema changes and falls back safely with temporary triggers", async () => {
  const { db, post, search, close } = fixture();
  try {
    const id = post("needle");
    const query = { keywords: ["needle"] };
    const write = "UPDATE actions SET updated_at=updated_at+1 WHERE id=(SELECT min(id) FROM actions)";
    expect(await search(query)).toMatchObject({ total: 1 });
    db.run(write);
    for (const temp of ["", "TEMP"]) {
      db.exec(`CREATE ${temp} TRIGGER late AFTER UPDATE OF updated_at ON actions
        BEGIN UPDATE messages SET text='withdrawn' WHERE id=${id}; END`);
      expect(await search(query)).toMatchObject({ total: 1 });
      expect(db.run(write).changes).toBe(1);
      expect(await search(query)).toMatchObject({ total: 0 });
      db.exec("DROP TRIGGER late");
      db.run("UPDATE messages SET text='needle' WHERE id=?", id);
    }
  } finally { close(); }
});

it("rejects repeated cross-batch swaps and reconciles an interrupted build after a single swap", async () => {
  const { post, db, ledger, lin, close } = fixture();
  const send = vi.spyOn(Worker.prototype, "postMessage");
  try {
    const a = post("signal " + "pad ".repeat(50));
    for (let i = 0; i < 140; i++) post(i === 40 || i === 41 ? "signal signal" : "padding");
    const b = post("absent");
    const args = { keywords: ["signal"], limit: 2 };
    let reversed = false;
    function swap() {
      reversed = !reversed;
      db.transaction(() => {
        db.run("UPDATE messages SET text=? WHERE id=?", reversed ? "absent" : "signal", a);
        db.run("UPDATE messages SET text=? WHERE id=?", reversed ? "signal" : "absent", b);
      });
    }
    async function query(repeat: boolean) {
      let swaps = 0;
      const read = ledger.searchBatches!(lin.sessionId, args);
      let step = read.next();
      while (!step.done) {
        await step.value;
        const sent = send.mock.calls.flatMap(([request]) => request.batch ?? []);
        if ((repeat || !swaps) && sent.some(doc => doc.ref.id === a)) {
          expect(sent.some(doc => doc.ref.id === b)).toBe(false);
          swap();
          swaps++;
        }
        send.mockClear();
        step = read.next();
      }
      expect(swaps).toBe(1);
      return step.value.data;
    }
    await expect(query(true)).rejects.toThrow(/重试/);
    const actual = await query(false);
    expect(actual).toMatchObject({ total: 3 });
    expect(actual).toEqual({ ...ledger.hubCall(lin.sessionId, "search", args).data, cursor: expect.any(String) });
  } finally { send.mockRestore(); close(); }
});

it("refreshes worker status without invalidating the continuation", async () => {
  const { ledger, lin, search, close } = fixture();
  try {
    const ids = ["one", "two"].map(name => ledger.hubCall(lin.sessionId, "worker.start", {
      title: "match " + name, task: "job", noWorktree: true, requestId: name, newGroup: name,
    }, {}).data.worker.id);
    const page = await search({ keywords: ["match"], limit: 1, scope: "workers" });
    for (const workerId of ids) ledger.hubCall(lin.sessionId, "worker.end", { workerId, requestId: "end" + workerId }, {});
    expect(await search({ cursor: page.cursor! })).toMatchObject({ total: 2, hits: [{ status: "已收工" }] });
  } finally { close(); }
});

it("keeps three proven scopes hot and discards dormant indexes and cursors on archive", async () => {
  const { ledger, lin, search, post, createPm, close } = fixture();
  const send = vi.spyOn(Worker.prototype, "postMessage");
  const batches = () => send.mock.calls.filter(([request]) => request.batch);
  try {
    const other = createPm("Other");
    ledger.hubCall(lin.sessionId, "worker.start", { title: "match", task: "matching", noWorktree: true });
    const at = post("match one");
    post("match two");
    const args = { keywords: ["match"], limit: 1 };
    const scopes = ["all", "user", "workers"] as const;
    const pages = [];
    for (const scope of scopes) pages.push(await search({ ...args, scope }));
    expect(batches()).toHaveLength(3);
    send.mockClear();
    await search({ at, around: 0 });
    for (const page of pages) expect(await search({ cursor: page.cursor! })).toMatchObject({ hits: [expect.anything()] });
    expect(batches()).toHaveLength(0);
    await search(args, other);
    const waiting = ledger.searchBatches!(lin.sessionId, { cursor: pages[1]!.cursor! });
    const step = waiting.next();
    expect(step.done).toBe(false);
    await step.value;
    ledger.archivePm(lin.pmId);
    ledger.unarchivePm(lin.pmId);
    expect(() => waiting.next()).toThrow(/变化/);
    await expect(search({ cursor: pages[1]!.cursor! })).rejects.toThrow(/续页/);
    send.mockClear();
    await search({ ...args, scope: "workers" });
    expect(batches()).toHaveLength(1);
  } finally { send.mockRestore(); close(); }
});

it("finishes a pending page once when another project's cached session is archived", async () => {
  const { ledger, db, lin, search, post, createPm, close } = fixture();
  const send = vi.spyOn(Worker.prototype, "postMessage");
  try {
    const other = createPm("Other");
    const first = post("match first", other);
    post("match last", other);
    post("match private");
    post("match local");
    const args = { keywords: ["match"], limit: 1 };
    const page = await search(args, other);
    const local = await search(args);
    const audits = () => db.get<{ n: number }>("SELECT count(*) n FROM hub_calls WHERE command='search'")!.n;
    const before = audits();
    send.mockClear();
    const pending = search({ cursor: page.cursor! }, other);
    expect(send.mock.calls[0]?.[0]).toMatchObject({ start: expect.any(String) });
    ledger.archivePm(lin.pmId);
    ledger.unarchivePm(lin.pmId);
    expect(await pending).toMatchObject({ total: 2, hits: [{ messageId: first }] });
    expect(audits()).toBe(before + 1);
    expect(send.mock.calls.filter(([r]) => r.start)).toHaveLength(1);
    await expect(search({ cursor: local.cursor! })).rejects.toThrow(/续页/);
    send.mockClear();
    await search(args);
    expect(send.mock.calls.some(([r]) => r.batch)).toBe(true);
  } finally { send.mockRestore(); close(); }
});

const rejections = ["build", "reuse", "frozen", "append"].flatMap(path =>
  ["grow", "revalidate", "archive"].map(action => ({ path, action })));

it.each(rejections)("keeps the rejected $path index mapped before $action", async ({ path, action }) => {
  const { ledger, lin, post, db, createPm, search, close } = fixture();
  const send = vi.spyOn(Worker.prototype, "postMessage");
  const start = () => send.mock.calls.findLast(([r]) => r.start)![0];
  try {
    const other = createPm("Other");
    post("match other", other);
    post("match one");
    post("match two");
    const args = { keywords: ["match"], limit: 1 };
    const small = await search(args);
    const target = post("match three");
    const old = { cursor: (await search(args)).cursor! };
    db.get("UPDATE messages SET text='edited' WHERE id=? RETURNING id", target);
    if (path === "append") await search({ cursor: small.cursor! });
    if (path === "reuse" || path === "frozen") await search(args);
    if (path === "frozen") await search(args, other);
    await expect(search(old)).rejects.toThrow(/记录有变化或续页已过期/);
    const rejected = start();
    expect(rejected.mode).toBe(path === "frozen" ? "reuse" : path);
    if (action === "revalidate") {
      expect(await search(args)).toMatchObject({ total: 2 });
      expect(start()).toMatchObject({ mode: "reuse", base: rejected.start });
    }
    if (action !== "archive") {
      post("match four");
      expect(await search(args)).toMatchObject({ total: 3 });
      expect(start()).toMatchObject({ mode: action === "grow" ? "build" : "append", base: rejected.start });
      return;
    }
    await search(args, other);
    if (path === "frozen") expect(start().mode).toBe("reuse");
    ledger.archivePm(lin.pmId);
    expect(send.mock.calls.some(([r]) => r.forget?.includes(rejected.corpus))).toBe(true);
    ledger.unarchivePm(lin.pmId);
    await expect(search(old)).rejects.toThrow(/续页/);
    await search(args);
    expect(start()).toMatchObject({ mode: "build", base: undefined });
  } finally { send.mockRestore(); close(); }
});

it.each(["all", "chat", "user", "workers"] as const)("appends the complete tail after a successful %s rewind", async scope => {
  const { ledger, lin, post, search, close, clock } = fixture();
  const send = vi.spyOn(Worker.prototype, "postMessage");
  const start = () => send.mock.calls.findLast(([r]) => r.start)![0];
  try {
    ledger.hubCall(lin.sessionId, "worker.start", { title: "match", task: "match", noWorktree: true });
    post("match first");
    post("match second");
    const args = { keywords: ["match"], scope };
    const more = { cursor: (await search({ ...args, limit: 1 })).cursor! };
    const second = await search(more);
    expect(start().mode).toBe("reuse");
    const id = post("match third");
    await search(args);
    expect(await search(more)).toEqual(second);
    expect(start().mode).toBe("build");
    await search({ ...args, scope: scope === "user" ? "workers" : "user" });
    send.mockClear();
    expect(await search(args)).toEqual(ledger.hubCall(lin.sessionId, "search", args).data);
    expect(start().mode).toBe("append");
    const sent = () => send.mock.calls.flatMap(([r]) => r.batch ?? []).map(doc => doc.ref.id);
    expect(sent()).toEqual(scope === "workers" ? [] : [id]);
    send.mockClear();
    ledger.applyDriverEvent(lin.sessionId, { type: "agent.text", uuid: "reply", text: "match", at: ++clock.now });
    expect(await search(args)).toEqual(ledger.hubCall(lin.sessionId, "search", args).data);
    expect(start().mode).toBe("append");
    expect(sent()).toHaveLength(scope === "chat" || scope === "all" ? 1 : 0);
  } finally { send.mockRestore(); close(); }
});

it.each(["late", "equal", "mixed", "linked", "fractional"])("checks every tail row against all floating answers: %s", async kind => {
  const { ledger, db, lin, clock, search, post, createPm, close } = fixture();
  const send = vi.spyOn(Worker.prototype, "postMessage");
  try {
    const other = createPm("Other");
    const latest = clock.now + 20;
    const times = [latest, latest - 10];
    if (kind === "equal") times.reverse();
    for (const at of times) {
      const card = ledger.hubCall(lin.sessionId, "ask", { text: "question" }).data;
      clock.now = at;
      const notice = ledger.resolveRouterItem(card.item!.id, { clientId: String(at), note: "match" }).messageId!;
      ledger.applyDriverEvent(lin.sessionId, { type: "message.delivered", messageIds: [notice], at });
      if (kind !== "linked") db.run("DELETE FROM messages WHERE id=?", notice);
      if (kind === "fractional" && at === latest) {
        db.run("UPDATE router_items SET resolution_json=json_set(resolution_json,'$.resolvedAt',?) WHERE id=?", at + 0.5, card.item!.id);
      }
    }
    const args = { keywords: ["match"] };
    const check = async (mode: string) => {
      send.mockClear();
      expect(await search(args)).toEqual(ledger.hubCall(lin.sessionId, "search", args).data);
      expect(send.mock.calls.find(([r]) => r.start)?.[0].mode).toBe(mode);
    };
    await check("build");
    await check("reuse");
    const tool = (delta: number) => {
      clock.now = latest + delta;
      ledger.applyDriverEvent(lin.sessionId, { type: "agent.tool", name: "read_file", uuid: String(delta),
        toolUseId: String(delta), input: {}, at: clock.now });
    };
    post("foreign", other);
    tool(kind === "late" || kind === "fractional" ? 1 : kind === "equal" ? 0 : -1);
    if (kind === "mixed") tool(2);
    await check(kind === "late" || kind === "linked" ? "append" : "build");
    if (kind === "late") {
      expect(send.mock.calls.some(([r]) => r.batch)).toBe(false);
      post("match after tool");
      tool(2);
      await check("append");
      expect(send.mock.calls.flatMap(([r]) => r.batch ?? [])).toHaveLength(1);
      tool(-1);
      await check("build");
    }
  } finally { send.mockRestore(); close(); }
});

it("invalidates a rejected page when its out-of-window notice disappears", async () => {
  const { ledger, lin, post, db, search, clock, close } = fixture();
  const send = vi.spyOn(Worker.prototype, "postMessage");
  try {
    post("match first");
    const card = ledger.hubCall(lin.sessionId, "ask", { text: "match" }).data;
    const args = { keywords: ["match"] };
    const old = await search({ ...args, limit: 1 });
    const notice = ledger.resolveRouterItem(card.item!.id, { clientId: "reply", note: "match" }).messageId!;
    ledger.applyDriverEvent(lin.sessionId, { type: "message.delivered", messageIds: [notice], at: ++clock.now });
    await search(args);
    await expect(search({ cursor: old.cursor! })).rejects.toThrow(/记录有变化/);
    db.run("DELETE FROM messages WHERE id=?", notice);
    post("match later");
    send.mockClear();
    expect(await search(args)).toEqual(ledger.hubCall(lin.sessionId, "search", args).data);
    expect(send.mock.calls.find(([r]) => r.start)?.[0].mode).toBe("build");
  } finally { send.mockRestore(); close(); }
});
