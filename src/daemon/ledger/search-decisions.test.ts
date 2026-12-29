import { expect, it } from "vitest";
import { createPmFrictionFixture } from "./pm-friction-fixture.ts";

it("orders step replies at settlement, keeping PM decisions and uncertain actors out of owner words", () => {
  const f = createPmFrictionFixture();
  try {
    const { ledger, lin, db } = f;
    const steps = ["one", "two", "three"].map(key => ({ key, title: key, deps: [] }));
    const graphId = f.createGraph({ title: "Steps", steps }).data.graph.id;
    const ask = (node: string) => ledger.hubCall(lin.sessionId, "ask", {
      graphId, node, text: "问题信号", options: ["实际信号", "推荐信号" + "候".repeat(80)], recommended: "2",
    }).data.messageId;
    const a = ask("one");
    ask("two");
    const b = ask("three");
    const post = (clientId: string) => ledger.postUserMessage({ conversationId: lin.conversationId, clientId, text: "实际信号" }).messageId;
    f.clock.now += 1000;
    const middle = post("middle");
    ledger.decideTaskNode(graphId, "one", { clientId: "user", choice: "实际信号", askMessageId: a, note: "补".repeat(100) + "只改标题" });
    const last = post("last");
    ledger.hubCall(lin.sessionId, "graph.decide", { graphId, nodeKey: "two", choice: "实际信号", note: "经理意见" });
    ledger.decideTaskNode(graphId, "three", { clientId: "feishu:external", choice: "实际信号", askMessageId: b, note: "外部意见" });
    const keywords = ["推荐信号", "只改标题"];
    const mixed = ledger.hubCall(lin.sessionId, "search", { keywords });
    expect(mixed.data).toMatchObject({ hits: [{ where: "pm", createdAt: ledger.getMessage(a)!.createdAt, snippet: expect.stringMatching(/未选.*用户答复.*只改标题/u) }] });
    expect(mixed.text).toMatch(/提问.*用户答复.*未选.*用户答复.*只改标题/u);
    expect(ledger.hubCall(lin.sessionId, "search", { keywords, scope: "user" }).data).toMatchObject({ total: 0 });
    const user = (word: string) => ledger.hubCall(lin.sessionId, "search", { keywords: [word], scope: "user" }).data;
    expect(user("实际信号")).toMatchObject({ hits: [{ messageId: last }, { messageId: a }, { messageId: middle }] });
    for (const word of ["问题信号", "推荐信号", "经理意见", "外部意见"]) expect(user(word)).toMatchObject({ total: 0 });
    expect(ledger.hubCall(lin.sessionId, "search", { keywords: ["经理意见"] }).text).toContain("PM 定案");
    expect(ledger.hubCall(lin.sessionId, "search", { at: b, around: 0 }).text).toContain("决定人未确认");
    db.run("UPDATE messages SET meta = json_remove(meta, '$.decision') WHERE id = ?", a);
    expect(user("只改标题")).toMatchObject({ total: 1 });
    db.run("UPDATE task_graph_steps SET decision_json = NULL WHERE graph_id = ? AND node_key = 'one'", graphId);
    expect(user("只改标题")).toMatchObject({ total: 0 });
  } finally {
    f.close();
  }
});
