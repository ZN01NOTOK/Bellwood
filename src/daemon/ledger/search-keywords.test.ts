import { Worker } from "node:worker_threads";
import { expect, it, vi } from "vitest";
import { createAgentApi } from "../agent-api/server.ts";
import { createSessionTokens } from "../agent-api/tokens.ts";
import { createPmFrictionFixture } from "./pm-friction-fixture.ts";

it("centers snippets on the original span across compatibility folds, combining marks and whitespace", () => {
  const { ledger, lin, close } = createPmFrictionFixture();
  try {
    const cases = [
      ["㍿".repeat(32), "决定改成蓝色", "决定改成蓝色"],
      ["ﬃ".repeat(32), "决定改成红色", "决定改成红色"],
      ["Ａ".repeat(32), "决定改成绿色", "决定改成绿色"],
      ["e\u0301".repeat(100), "🦊Cafe\u0301", "🦊café"],
      ["🦊".repeat(100) + " \n ".repeat(50), "㍿ﬃ", "株式会社ffi"],
      ["前".repeat(200), "e\u0301".repeat(35), "é".repeat(35)],
      ["rundown " + "前".repeat(100), "running", "runs"],
      ["font unrelated " + "前".repeat(100), "fontSize", "font size"],
    ] as const;
    for (const [prefix, original, word] of cases) {
      const text = prefix + original + "。".repeat(200);
      const id = ledger.postUserMessage({ conversationId: lin.conversationId, clientId: word, text }).messageId;
      const { data } = ledger.hubCall(lin.sessionId, "search", { keywords: [word] });
      if (data.mode !== "search") throw new Error("expected hits");
      const hit = data.hits.find(h => h.messageId === id);
      expect(hit?.snippet, word).toContain(original);
      expect(ledger.getMessage(id)!.text).toBe(text);
    }
  } finally { close(); }
});

it("ranks alternatives, symbols, code and scripts within the reader's corpus", () => {
  const { ledger, lin, close, createPm } = createPmFrictionFixture();
  try {
    let seq = 0;
    const post = (text: string, pm = lin) =>
      ledger.postUserMessage({ conversationId: pm.conversationId, clientId: String(++seq), text }).messageId;
    const search = (...keywords: string[]) => ledger.hubCall(lin.sessionId, "search", { keywords }).data;
    const exact = post("ＲＵＮ plus 走る 안녕하세요 ภาษาไทย 字号 🦊");
    const extra = post("running fontSize");
    const first = search("run", "字号");
    expect(first).toMatchObject({ counts: [2, 1], total: 2, direct: 2 });
    expect(search("runs", "字号")).toMatchObject({
      counts: [2, 1], direct: 1, hits: [{ messageId: exact }, { messageId: extra }],
    });
    expect(search("font size")).toMatchObject({ direct: 0, hits: [{ messageId: extra }] });
    for (const word of ["🦊", "走る", "하세요", "ไทย", "字号"]) expect(search(word)).toMatchObject({ hits: [{ messageId: exact }] });
    expect(search('") OR 字号*')).toMatchObject({ total: 0 });
    post("run 字号 ".repeat(300), createPm("Other"));
    expect(search("run", "字号")).toEqual(first);
    post("\ua15e");
    expect(search("\u0a15")).toMatchObject({ total: 0 });
    expect(search("\ua15e")).toMatchObject({ direct: 1 });
  } finally { close(); }
});

it("drops a question only when its answer covers every term at equal or greater strength", () => {
  const { ledger, lin, clock, close } = createPmFrictionFixture();
  try {
    const card = ledger.hubCall(lin.sessionId, "ask", { text: "runs" }).data;
    const notice = ledger.resolveRouterItem(card.item!.id, { clientId: "reply", note: "running blue" }).messageId!;
    ledger.applyDriverEvent(lin.sessionId, { type: "message.delivered", messageIds: [notice], at: ++clock.now });
    const search = (...keywords: string[]) => ledger.hubCall(lin.sessionId, "search", { keywords }).data;
    const question = { messageId: card.messageId, snippet: expect.stringContaining("runs") };
    const answer = { messageId: card.messageId, answer: true };
    expect(search("runs")).toMatchObject({ direct: 1, hits: [question, answer] });
    const both = search("runs", "blue");
    expect(both).toMatchObject({ total: 2, direct: 2, counts: [2, 1], hits: [answer, question] });
    expect(search("blue", "runs")).toEqual({ ...both, counts: [1, 2] });
    expect(search("runs", "running", "blue")).toMatchObject({ total: 2, direct: 2, counts: [2, 2, 1] });
    for (const word of ["run", "running"]) {
      expect(search(word, "blue")).toMatchObject({ total: 1, direct: 1, counts: [1, 1], hits: [answer] });
    }
    const keywords = ["runs", "blue"];
    const first = ledger.hubCall(lin.sessionId, "search", { keywords, limit: 1 }).data;
    expect(first).toMatchObject({ total: 2, hits: [answer], truncated: true });
    const next = () => ledger.hubCall(lin.sessionId, "search", { cursor: first.cursor! }).data;
    const second = next();
    expect(second).toMatchObject({ direct: 2, counts: [2, 1], hits: [question], truncated: false });
    expect(next()).toEqual(second);
    expect(ledger.hubCall(lin.sessionId, "search", { keywords, scope: "user" }).data)
      .toMatchObject({ total: 0, direct: 0, counts: [0, 0], hits: [] });
  } finally { close(); }
});

it("reuses the index through the API and rechecks the snapshot after silent mutations", async () => {
  const { ledger, db, lin, close } = createPmFrictionFixture();
  const tokens = createSessionTokens();
  const app = createAgentApi({ ledger, tokens });
  const token = tokens.issue(lin.sessionId);
  const query = async (payload: object) => (await app.inject({ method: "POST", url: "/v1/search",
    headers: { authorization: `Bearer ${token}` }, payload })).json();
  try {
    const post = (text: string) => ledger.postUserMessage({ conversationId: lin.conversationId, clientId: text, text }).messageId;
    const a = post("match A");
    post("match B");
    const args = { keywords: ["match"], limit: 1 };
    const [one, two] = await Promise.all([query(args), query(args)]);
    expect(one).toMatchObject({ ok: true, data: { total: 2, truncated: true } });
    expect(two.data.hits).toEqual(one.data.hits);
    const more = { cursor: one.data.cursor };
    post("match C");
    const second = await query(more);
    expect(second).toMatchObject({ data: { total: 2, hits: [{ messageId: a }], truncated: false } });
    expect(second.text).toContain("新增");
    expect(await query(more)).toEqual(second);
    db.run("UPDATE messages SET text='changed' WHERE id=?", a);
    expect(await query(more)).toMatchObject({ ok: false });
    expect(await query(args)).toMatchObject({ data: { total: 2 } });
    expect(await query({ keywords: ["changed"] })).toMatchObject({ data: { total: 1 } });
    db.run("UPDATE messages SET status='cancelled' WHERE id=?", a);
    expect(await query({ keywords: ["changed"] })).toMatchObject({ data: { total: 0 } });
    const send = vi.spyOn(Worker.prototype, "postMessage").mockImplementationOnce(function (this: Worker) {
      void this.terminate();
    });
    try {
      expect(await query(args)).toMatchObject({ ok: false, code: "conflict" });
    } finally { send.mockRestore(); }
    expect(await query(args)).toMatchObject({ ok: true, data: { total: 2 } });
    const owner = { keywords: ["match"], scope: "user" };
    const original = await query(owner);
    const card = ledger.hubCall(lin.sessionId, "ask", { text: "choice", options: ["match", "alternative"] }).data;
    ledger.resolveRouterItem(card.item!.id, { clientId: "reply", choice: "match" });
    const warned = await query(owner);
    expect(warned.text).toContain("决定人未确认");
    expect(warned.data).toEqual(original.data);
    expect((await query({ ...owner, keywords: ["alternative"] })).text).not.toContain("决定人未确认");
    db.run("UPDATE messages SET status='cancelled' WHERE id=?", card.messageId);
    expect(await query(owner)).toEqual(original);
  } finally { await app.close(); close(); }
});
