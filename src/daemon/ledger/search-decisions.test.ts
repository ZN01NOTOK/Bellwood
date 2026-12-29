import { expect, it } from "vitest";
import { createPmFrictionFixture } from "./pm-friction-fixture.ts";

it("orders step replies at settlement, keeping PM decisions and uncertain actors out of owner words", () => {
  const f = createPmFrictionFixture();
  try {
    const { ledger, lin, db } = f;
    const steps = ["one", "two", "three"].map(key => ({ key, title: key, deps: [] }));
    const graphId = f.createGraph({ title: "Steps", steps }).data.graph.id;
    const ask = (node: string) => ledger.hubCall(lin.sessionId, "ask", {
      graphId, node, text: "问题信号", options: ["实际信号", "推荐信号"], recommended: "推荐信号",
    }).data.messageId;
    const a = ask("one");
    ask("two");
    const b = ask("three");
    const post = (clientId: string) => ledger.postUserMessage({ conversationId: lin.conversationId, clientId, text: "实际信号" }).messageId;
    const middle = post("middle");
    ledger.decideTaskNode(graphId, "one", { clientId: "user", choice: "实际信号", askMessageId: a, note: "只改标题" });
    const last = post("last");
    ledger.hubCall(lin.sessionId, "graph.decide", { graphId, nodeKey: "two", choice: "实际信号", note: "经理意见" });
    ledger.decideTaskNode(graphId, "three", { clientId: "feishu:external", choice: "实际信号", askMessageId: b, note: "外部意见" });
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
