import { Worker } from "node:worker_threads";
import { expect, it, vi } from "vitest";
import { createAgentApi } from "../agent-api/server.ts";
import { createSessionTokens } from "../agent-api/tokens.ts";
import { createPmFrictionFixture } from "./pm-friction-fixture.ts";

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
  } finally { await app.close(); close(); }
});
