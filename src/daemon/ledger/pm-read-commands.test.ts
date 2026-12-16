import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pendingDecisionsOf } from "../../shared/decisions.ts";
import { truncateChars } from "../../shared/domain.ts";
import { HUB_HELP_ONLY_COMMANDS } from "../../shared/hub.ts";
import { ASK_BODY_MAX_CHARS, ASK_LIST_MAX } from "../../shared/limits.ts";
import { formatAskDetail, formatPendingAskList, pendingAsksNote, pendingAsksSection, type PendingAsk } from "../../shared/pending-asks.ts";
import { askDetailOf, pendingAsksOfPm } from "./pending-asks.ts";
import { createPmFrictionFixture, reportBlock, type PmFrictionFixture } from "./pm-friction-fixture.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

describe("S7: read a card (hub ask list, ask show, delivery note)", () => {
  let f: PmFrictionFixture;

  beforeEach(() => {
    f = createPmFrictionFixture();
  });

  afterEach(() => {
    f.close();
  });

  it("S7.1: ask show prints the full legacy question, options, recommendation, files, age, and status", async () => {
    const filePath = join(f.root, "plan.md");
    writeFileSync(filePath, "# plan\n");
    const sharedFiles = await f.ledger.shareHubFiles(f.lin.sessionId, [{ label: "方案", path: filePath }]);
    const longContext = "背景细节：".repeat(120) + "尾部关键句-UNTRUNCATED-MARKER";
    const question = "测试台要不要用独立数据目录？";
    const asked = f.ledger.hubCall(
      f.lin.sessionId,
      "ask",
      {
        text: question,
        options: ["独立数据目录", "复用现有目录"],
        recommended: "独立数据目录",
        files: [{ label: "方案", path: filePath }],
      },
      { sharedFiles },
    ).data;
    const itemId = asked.item!.id;
    f.db.run("UPDATE messages SET text = ? WHERE id = ?", `${question}\n\n${longContext}`, asked.messageId);
    f.db.run("UPDATE router_items SET context = ? WHERE id = ?", truncateChars(longContext, ASK_BODY_MAX_CHARS), itemId);
    f.clock.now += 3 * DAY;

    const detail = askDetailOf(f.db, f.lin.pmId, { itemId });
    expect(detail.text).toContain("尾部关键句-UNTRUNCATED-MARKER");
    expect(formatAskDetail(detail, f.clock.now)).toContain("尾部关键句-UNTRUNCATED-MARKER");

    const shown = f.ledger.hubCall(f.lin.sessionId, "ask.show", { itemId });
    expect(shown.data.ask.text).toContain("尾部关键句-UNTRUNCATED-MARKER");
    expect(shown.data.ask.options).toEqual(["独立数据目录", "复用现有目录"]);
    expect(shown.data.ask.recommended).toBe("独立数据目录");
    expect(shown.data.ask.deliverables).toHaveLength(1);
    expect(shown.data.ask.status).toEqual({ state: "waiting" });
    expect(shown.text).toContain("尾部关键句-UNTRUNCATED-MARKER");
    expect(shown.text).toContain("独立数据目录");
    expect(shown.text).toContain("方案");
    expect(shown.text).toMatch(/3\s*天/);
  });

  it("S7.2: ask list includes both independent cards and step cards with age and matches pendingDecisionsOf for this PM", async () => {
    const ask1 = f.ledger.hubCall(f.lin.sessionId, "ask", {
      text: "独立卡片问题",
      options: ["方案 A", "方案 B"],
    }).data;

    // Escalate a completed checkpoint to the user.
    const graph = f.createGraph({
      title: "方案评审图",
      steps: [{ key: "plan", title: "写方案", brief: "输出方案", confirm: true }],
    }).data.graph;
    const wid = f.showGraph(graph.id).nodes[0]!.activeWorkerId!;
    await f.startWorktree(wid);
    f.workerTurn(wid, reportBlock({ status: "做完了", summary: "方案初稿完成" }));
    await f.ledger.settleDriverEvents();
    f.ledger.hubCall(f.lin.sessionId, "ask", { graphId: graph.id, node: "plan", text: "方案可以通过吗？" });

    // Another PM's card must never leak into Lin's ask list.
    const zhou = f.createPm("周经理");
    f.ledger.hubCall(zhou.sessionId, "ask", { text: "周经理的独立卡", options: ["甲", "乙"] });

    f.clock.now += 2 * DAY;

    const listed = f.ledger.hubCall(f.lin.sessionId, "ask.list", {});
    const ledgerAsks = pendingAsksOfPm(f.db, f.lin.pmId);
    const routerDecisions = pendingDecisionsOf(f.ledger.snapshot()).filter((d) => d.pmId === f.lin.pmId);

    expect(ledgerAsks).toHaveLength(2);
    expect(listed.data.asks).toHaveLength(2);
    expect(ledgerAsks.map((a) => a.messageId).sort((a, b) => (a ?? 0) - (b ?? 0))).toEqual(
      routerDecisions.map((d) => d.askMessageId).sort((a, b) => (a ?? 0) - (b ?? 0)),
    );
    expect(listed.text).toContain(`#${ask1.item!.id}`);
    expect(listed.text).toContain("plan");
    expect(listed.text).toMatch(/2\s*天/);
    expect(listed.text).not.toContain("周经理的独立卡");
  });

  it("S7.3: ask show reflects an answered card after the user responds between list and show", () => {
    const ask = f.ledger.hubCall(f.lin.sessionId, "ask", {
      text: "选哪套缓存策略？",
      options: ["方案 A", "方案 B"],
    }).data;
    const itemId = ask.item!.id;
    f.ledger.resolveRouterItem(itemId, { clientId: "ans-1", choice: "方案 B", note: "先做保守版本" });

    const shown = f.ledger.hubCall(f.lin.sessionId, "ask.show", { itemId });
    expect(shown.data.ask.status).toMatchObject({ state: "answered", choice: "方案 B", note: "先做保守版本" });
    expect(shown.text).toContain("已回答");
    expect(shown.text).toContain("方案 B");
    expect(shown.text).toContain("先做保守版本");
  });

  it("S7.4: the note placed in front of a user message lists step cards, card ages, and ask.show/ask.list hints", async () => {
    f.ledger.hubCall(f.lin.sessionId, "ask", { text: "独立卡一", options: ["A", "B"] });
    const graph = f.createGraph({
      title: "步骤卡测试",
      steps: [{ key: "plan", title: "写方案", brief: "输出方案", confirm: true }],
    }).data.graph;
    const wid = f.showGraph(graph.id).nodes[0]!.activeWorkerId!;
    await f.startWorktree(wid);
    f.workerTurn(wid, reportBlock({ status: "做完了", summary: "完成" }));
    await f.ledger.settleDriverEvents();
    f.ledger.hubCall(f.lin.sessionId, "ask", { graphId: graph.id, node: "plan", text: "方案可以通过吗？" });
    f.clock.now += 3 * DAY;

    const { messageId } = f.ledger.postUserMessage({
      conversationId: f.lin.conversationId,
      clientId: "u-note-1",
      text: "顺便问下进展",
    });
    const delivered = f.ledger.deliveryOf(f.ledger.getMessage(messageId)!);
    const joined = delivered.prefixes.join("\n");
    expect(joined).toContain("独立卡一");
    expect(joined).toContain("plan");
    expect(joined).toMatch(/3\s*天/);
    expect(joined).toContain(HUB_HELP_ONLY_COMMANDS["ask.show"]);
    expect(joined).toContain(HUB_HELP_ONLY_COMMANDS["ask.list"]);
  });

  it("S7.5: formatPendingAskList caps output at ASK_LIST_MAX and appends remaining count", () => {
    const now = f.clock.now;
    const asks: PendingAsk[] = Array.from({ length: ASK_LIST_MAX + 7 }, (_, i) => ({
      source: { kind: "ask", itemId: i + 1 },
      messageId: 100 + i,
      question: `问题 ${i + 1}`,
      askedAt: now - (i + 1) * HOUR,
    }));
    const text = formatPendingAskList(asks, now);
    expect(text).toContain("另有 7 张");
    expect(text).not.toContain(`问题 ${ASK_LIST_MAX + 1}`);

    const note = pendingAsksNote(asks.slice(0, 2), now);
    expect(note).toContain(HUB_HELP_ONLY_COMMANDS["ask.show"]);
    expect(note).toContain(HUB_HELP_ONLY_COMMANDS["ask.list"]);
    expect(pendingAsksSection([], now)).not.toBe("");
  });

  it("S7.6 (regression): hub ask close and --replace continue to work unchanged", () => {
    const first = f.ledger.hubCall(f.lin.sessionId, "ask", {
      text: "旧卡",
      options: ["A", "B"],
    }).data;
    const replaced = f.ledger.hubCall(f.lin.sessionId, "ask", {
      text: "替换后的新卡",
      options: ["A", "B"],
      replaceItemId: first.item!.id,
    }).data;
    expect(f.ledger.getRouterItem(first.item!.id)?.status).toBe("superseded");
    expect(f.ledger.getRouterItem(replaced.item!.id)?.status).toBe("pending");

    const closed = f.ledger.hubCall(f.lin.sessionId, "ask.close", { itemId: replaced.item!.id });
    expect(closed.text).toContain(`#${replaced.item!.id}`);
    expect(f.ledger.getRouterItem(replaced.item!.id)?.status).toBe("superseded");
  });
});
