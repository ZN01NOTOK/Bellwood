import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { COMPUTER_USE, COMPUTER_USE_INVENTORY, COMPUTER_USE_PLUGIN_KEY } from "../../../test/sandbox-approval-fixture.ts";
import {
  MAX_PENDING_CARDS_PER_PM, PENDING_APP_APPROVALS_SNAPSHOT_MAX, PENDING_SANDBOX_APPROVALS_SNAPSHOT_MAX, ROUTER_ACTIVE_ITEMS_SNAPSHOT_MAX,
  WAITING_ASK_QUESTION_CHARS, WAITING_CARDS_CURSOR_MAX, WAITING_CARDS_PAGE_BYTES, WAITING_CARDS_PAGE_SIZE,
  askOf, type Change, type LedgerErrorCode, type PmId, type SessionId, type WaitingCardRow, type WaitingCardsPage,
} from "../../shared/index.ts";
import { createLedger, type SqliteLedger } from "./index.ts";
import { workerOpsFixture } from "./test-helpers.ts";

const options = ["Yes", "No"];

function fixture() {
  const f = workerOpsFixture({ workerPlatform: "darwin" });
  f.ledger.patchCapabilities({ kind: "pm", pmId: f.pm.pm.id }, { set: { [COMPUTER_USE_PLUGIN_KEY]: true } });
  const ask = (sessionId: SessionId, text: string) => {
    f.advance(1);
    const { messageId, item } = f.ledger.hubCall(sessionId, "ask", { text, options }).data;
    return { messageId, itemId: item!.id };
  };
  const legacy = (count: number) => f.db.transaction(() => {
    for (let i = 0; i < count; i++) {
      f.db.run(`INSERT INTO messages (conversation_id, session_id, sender, kind, text, meta, dedupe_key, created_at, updated_at)
        VALUES (?, ?, 'agent', 'text', ?, '{"needsUser":true}', ?, ?, ?)`,
      f.pm.conversation.id, f.pm.sessionId, `Legacy ${i}`, `ask:${f.pm.sessionId}:old-${i}`, f.now(), f.now());
    }
  });
  const sandboxed = (approve: boolean) => {
    const { worker } = f.ledger.hubCall(f.pm.sessionId, "worker.start", {
      title: "Inspect Calculator", task: "Check totals", vendor: "codex", noWorktree: true, noOuterSandbox: true, caps: "custom", allow: [COMPUTER_USE],
    }, { workspace: { kind: "ok", isRepoWithCommit: true, hasUncommittedChanges: false }, capabilityInventory: COMPUTER_USE_INVENTORY }).data;
    const { id } = f.db.get<{ id: number }>("SELECT id FROM worker_sandbox_approvals WHERE worker_id = ?", worker.id)!;
    if (approve) f.ledger.decideSandboxApproval!(id, { decision: "approve", clientId: "approve" });
    return { workerId: worker.id, approvalId: id };
  };
  const control = new AbortController();
  const waits: Promise<unknown>[] = [];
  const requestApp = (workerId: number, appId: string) => waits.push(f.ledger.appApprovals.request({
    sessionId: f.sessionOf(workerId), vendor: "codex", processKey: "process", requestKey: appId, capability: COMPUTER_USE,
    appId, appName: "Calculator", riskLevel: "low", warning: "Controls the app",
  }, control.signal));
  return { ...f, ask, legacy, sandboxed, requestApp, async close() {
    control.abort();
    await Promise.allSettled(waits);
    await f.close();
  } };
}

let f: ReturnType<typeof fixture>;
beforeEach(() => { f = fixture(); });
afterEach(async () => { await f.close(); });

function readAll(ledger: SqliteLedger, pmId: PmId): { cards: WaitingCardRow[]; pages: WaitingCardsPage[] } {
  const pages = [ledger.waitingCards(pmId, null)];
  while (pages.at(-1)!.next !== null) pages.push(ledger.waitingCards(pmId, pages.at(-1)!.next));
  return { cards: pages.flatMap(p => p.cards), pages };
}

function codeOf(run: () => unknown): LedgerErrorCode | null {
  try {
    run();
    return null;
  } catch (error) {
    return (error as { code: LedgerErrorCode }).code;
  }
}

const coverage = () => f.ledger.snapshot().waitingCoverage!;
const deleteMessage = (id: number) => f.db.run("DELETE FROM messages WHERE id = ?", id);

describe("waitingCoverage", () => {
  it("marks 52 questions as cut to 50, keeps the mark at 51 and clears it once the snapshot holds all of them", () => {
    const other = f.ledger.createPm({ name: "Other", persona: "" });
    const asked = [f.pm, other].flatMap(pm => Array.from({ length: 26 }, (_, i) => f.ask(pm.sessionId, `Question ${i}?`)));
    for (let i = 0; i < 120; i++) f.ledger.applyDriverEvent(f.pm.sessionId, { type: "agent.text", uuid: `out-${i}`, text: `Row ${i}`, at: f.now() + i });

    const snap = f.ledger.snapshot();
    expect(snap.router.items).toHaveLength(ROUTER_ACTIVE_ITEMS_SNAPSHOT_MAX);
    expect(snap.waitingCoverage).toEqual({ version: 1, decisionsTruncated: true, sandboxTruncated: false, appTruncated: false, serverNow: f.now() });
    const recent = snap.conversations.find(c => c.conversation.id === f.pm.conversation.id)!.messages;
    expect(recent.some(m => m.meta && "needsUser" in m.meta)).toBe(false);

    const cards = [f.pm, other].flatMap(pm => readAll(f.ledger, pm.pm.id).cards);
    expect(new Set(cards.map(c => c.origin === "decision" && c.askMessageId))).toEqual(new Set(asked.map(a => a.messageId)));
    expect(cards).toHaveLength(52);

    const answer = () => {
      const newest = f.ledger.snapshot().router.items[0]!;
      f.ledger.resolveRouterItem(newest.id, { optionIndex: 0, clientId: `answer-${newest.id}` });
    };
    answer();
    expect(coverage().decisionsTruncated).toBe(true);
    answer();
    expect(coverage().decisionsTruncated).toBe(false);
    expect(f.ledger.snapshot().router.items.filter(i => i.kind === "decision" && i.status === "pending")).toHaveLength(50);
    answer();
    expect(f.ledger.snapshot().router.items.filter(i => i.kind === "decision" && i.status === "pending")).toHaveLength(49);
    expect(coverage().decisionsTruncated).toBe(false);
  });

  it("reports sandbox and app approvals past their own caps without returning more of them", () => {
    type Approval = { origin: "sandbox" | "app"; approvalId: number; id: number; workerId: number; status: string; appId?: string };
    const expected: Approval[] = [];
    let appIndex = 0;
    const insert = (count: number) => {
      const first = f.sandboxed(true);
      for (let i = 0; i < count; i++) {
        const { workerId, approvalId } = f.sandboxed(false);
        const appId = `com.app.a${appIndex++}`;
        const { lastInsertRowid } = f.db.run(`INSERT INTO worker_app_approvals (worker_id, session_id, sandbox_approval_id, pm_id, conversation_id, vendor, process_key,
          app_id, app_name, status, created_at, expires_at, updated_at) VALUES (?, ?, ?, ?, ?, 'codex', 'p', ?, 'App', 'pending', ?, ?, ?)`,
        workerId, f.sessionOf(first.workerId), first.approvalId, f.pm.pm.id, f.pm.conversation.id, appId, f.now(), f.now() + 1_000, f.now());
        const id = Number(lastInsertRowid);
        expected.push({ origin: "sandbox", approvalId, id: approvalId, workerId, status: "pending" });
        expected.push({ origin: "app", approvalId: id, id, workerId, status: "pending", appId });
      }
    };
    const byApproval = (a: Approval, b: Approval) => a.origin.localeCompare(b.origin) || a.approvalId - b.approvalId;
    const readApprovals = () => readAll(f.ledger, f.pm.pm.id).cards.map((card): Approval => {
      if (card.origin !== "sandbox" && card.origin !== "app") throw new Error(`Unexpected card: ${card.origin}`);
      const { id, workerId, status } = card.approval;
      const row = { origin: card.origin, approvalId: card.approvalId, id, workerId, status };
      return card.origin === "app" ? { ...row, appId: card.approval.appId } : row;
    }).sort(byApproval);
    insert(PENDING_SANDBOX_APPROVALS_SNAPSHOT_MAX);
    expect(coverage()).toMatchObject({ sandboxTruncated: false, appTruncated: false });
    insert(1);
    const snap = f.ledger.snapshot();
    expect(snap.waitingCoverage).toMatchObject({ decisionsTruncated: false, sandboxTruncated: true, appTruncated: true });
    expect(snap.pendingSandboxApprovals).toHaveLength(PENDING_SANDBOX_APPROVALS_SNAPSHOT_MAX);
    expect(snap.pendingAppApprovals).toHaveLength(PENDING_APP_APPROVALS_SNAPSHOT_MAX);
    const before = readApprovals();
    expect(before).toHaveLength(102);
    expect(before).toEqual(expected.toSorted(byApproval));
    f.advance(1_000);
    expect(coverage().appTruncated).toBe(false);
    const after = readApprovals();
    expect(after).toHaveLength(51);
    expect(after).toEqual(expected.filter(a => a.origin === "sandbox").sort(byApproval));
  });
});

describe("waiting card pages", () => {
  it("returns the same message-backed cards as the plain request and names each source", () => {
    const { itemId, messageId } = f.ask(f.pm.sessionId, "Q".repeat(120));
    f.legacy(1);
    const sandbox = f.sandboxed(false);
    f.requestApp(f.sandboxed(true).workerId, "com.apple.calculator");
    const plain = f.ledger.pendingCards(f.pm.pm.id);
    const { cards } = readAll(f.ledger, f.pm.pm.id);
    expect(cards.map(c => c.origin)).toEqual(["decision", "legacy", "sandbox", "app"]);
    expect(plain.map(({ askMessageId, question, createdAt, origin }) => ({ askMessageId, question, createdAt, origin })))
      .toEqual(cards.map(({ askMessageId, question, createdAt, origin }) => ({ askMessageId, question, createdAt, origin })));
    expect(plain[0]).toEqual({ askMessageId: messageId, question: "Q".repeat(WAITING_ASK_QUESTION_CHARS + 1), createdAt: f.now(), origin: "decision", itemId });
    expect(plain[2]).toMatchObject({ sandboxApprovalId: sandbox.approvalId, approvalId: sandbox.approvalId });
    const snap = f.ledger.snapshot();
    expect(cards[2]).toMatchObject({ approvalId: sandbox.approvalId, approval: snap.pendingSandboxApprovals![0] });
    expect(cards[3]).toMatchObject({ approval: snap.pendingAppApprovals![0], expiresAt: snap.pendingAppApprovals![0]!.expiresAt });
    expect(plain[3]).toMatchObject({ approvalId: snap.pendingAppApprovals![0]!.id, expiresAt: snap.pendingAppApprovals![0]!.expiresAt });
  });

  it("keeps a decision and both approvals answerable after their messages are gone", () => {
    const { itemId, messageId } = f.ask(f.pm.sessionId, "Ship it?");
    const sandbox = f.sandboxed(false);
    f.requestApp(f.sandboxed(true).workerId, "com.apple.calculator");
    const app = f.ledger.snapshot().pendingAppApprovals![0]!;
    for (const id of [messageId, app.messageId!, f.ledger.snapshot().pendingSandboxApprovals![0]!.messageId!]) deleteMessage(id);

    expect(f.ledger.pendingCards(f.pm.pm.id)).toEqual([]);
    const { cards } = readAll(f.ledger, f.pm.pm.id);
    expect(cards).toEqual([
      expect.objectContaining({ origin: "decision", itemId, askMessageId: null, question: "Ship it?", item: expect.objectContaining({ id: itemId, options, status: "pending" }) }),
      expect.objectContaining({ origin: "sandbox", approvalId: sandbox.approvalId, askMessageId: null, approval: expect.objectContaining({ taskSummary: "Check totals" }) }),
      expect.objectContaining({ origin: "app", approvalId: app.id, askMessageId: null, approval: expect.objectContaining({ appName: "Calculator", warning: "Controls the app" }) }),
    ]);
    expect(cards.every(c => c.question.length > 0 && c.question.length <= WAITING_ASK_QUESTION_CHARS + 1)).toBe(true);

    f.ledger.resolveRouterItem(itemId, { optionIndex: 0, clientId: "decision" });
    f.ledger.decideSandboxApproval!(sandbox.approvalId, { decision: "approve", clientId: "sandbox" });
    f.ledger.decideAppApproval!(app.id, { decision: "deny", clientId: "app" });
    expect(readAll(f.ledger, f.pm.pm.id).cards).toEqual([]);
  });

  it("drops settled, mismatched and ended sources", () => {
    const closed = f.ask(f.pm.sessionId, "Closed?");
    const mismatched = f.ask(f.pm.sessionId, "Mismatched?");
    const kept = f.ask(f.pm.sessionId, "Kept?");
    f.db.run("UPDATE messages SET meta = json_set(meta, '$.closed', json('true')) WHERE id = ?", closed.messageId);
    f.db.run("UPDATE messages SET meta = json_set(meta, '$.blockerRef.blockerId', 9) WHERE id = ?", mismatched.messageId);
    f.hub("worker.end", { workerId: f.sandboxed(false).workerId });
    expect(readAll(f.ledger, f.pm.pm.id).cards.map(c => c.askMessageId)).toEqual([kept.messageId]);
  });

  it("pages in source order without gaps, and skips cards settled between pages", () => {
    const decisions = Array.from({ length: 5 }, (_, i) => f.ask(f.pm.sessionId, `Question ${i}?`));
    f.legacy(120);
    f.sandboxed(false);
    const { cards, pages } = readAll(f.ledger, f.pm.pm.id);
    expect(pages.map(p => p.cards.length)).toEqual([WAITING_CARDS_PAGE_SIZE, WAITING_CARDS_PAGE_SIZE, 26]);
    expect(new Set(cards.map(c => c.askMessageId)).size).toBe(126);
    expect(cards.map(c => c.origin)).toEqual([...Array(5).fill("decision"), ...Array(120).fill("legacy"), "sandbox"]);
    expect(pages.every(p => p.next === null || p.next.length <= WAITING_CARDS_CURSOR_MAX)).toBe(true);

    const first = f.ledger.waitingCards(f.pm.pm.id, null);
    const later = f.ledger.pendingCards(f.pm.pm.id).filter(c => !first.cards.some(p => p.askMessageId === c.askMessageId)).sort((a, b) => a.askMessageId - b.askMessageId);
    f.db.run("UPDATE messages SET meta = json_set(meta, '$.answered', json('true')) WHERE id = ?", later[0]!.askMessageId);
    f.ledger.resolveRouterItem(decisions[0]!.itemId, { optionIndex: 0, clientId: "between" });
    const second = f.ledger.waitingCards(f.pm.pm.id, first.next);
    expect(second.cards[0]!.askMessageId).toBe(later[1]!.askMessageId);
    expect(second.seq).toBe(first.seq);
    expect(f.ledger.waitingCards(f.pm.pm.id, null).seq).toBeGreaterThan(first.seq);
  });

  it("keeps a cursor through another project's changes and rejects it for another project, a forged position or a restarted daemon", () => {
    f.legacy(60);
    const other = f.ledger.createPm({ name: "Other", persona: "" });
    const { next } = f.ledger.waitingCards(f.pm.pm.id, null);
    f.ask(other.sessionId, "Unrelated?");
    expect(f.ledger.waitingCards(f.pm.pm.id, next).cards).toHaveLength(10);

    const read = (cursor: string, pmId = f.pm.pm.id) => codeOf(() => f.ledger.waitingCards(pmId, cursor));
    expect(read(next!, other.pm.id)).toBe("invalid");
    for (const bad of ["", ".", "x", next!.replace(/^(\d+\.\d+)\.\d+/, "$1.1"), `${next}x`, next!.slice(0, -1), "9".repeat(WAITING_CARDS_CURSOR_MAX + 1)]) {
      expect(read(bad), bad).toBe("invalid");
    }
    const restarted = createLedger(f.db, { now: f.now, dataHome: f.root, pmHomeRoot: f.root });
    try {
      expect(codeOf(() => restarted.waitingCards(f.pm.pm.id, next))).toBe("invalid");
      expect(readAll(restarted, f.pm.pm.id).cards).toHaveLength(60);
    } finally { restarted.close(); }
  });

  it("refuses unknown and archived projects, also with a valid cursor", () => {
    f.legacy(60);
    const { next } = f.ledger.waitingCards(f.pm.pm.id, null);
    expect(codeOf(() => f.ledger.waitingCards(999, null))).toBe("not_found");
    f.ledger.archivePm(f.pm.pm.id);
    expect(codeOf(() => f.ledger.waitingCards(f.pm.pm.id, null))).toBe("not_found");
    expect(codeOf(() => f.ledger.waitingCards(f.pm.pm.id, next))).toBe("not_found");
  });

  it("splits oversized pages by bytes and still reaches every card", () => {
    const items = Array.from({ length: 12 }, (_, i) => f.ask(f.pm.sessionId, `Question ${i}?`));
    for (const { messageId } of items) deleteMessage(messageId);
    f.db.run("UPDATE router_items SET context = ?", "界".repeat(33_000));
    const { cards, pages } = readAll(f.ledger, f.pm.pm.id);
    expect(cards.map(c => c.origin === "decision" && c.itemId)).toEqual(items.map(i => i.itemId));
    expect(pages.length).toBeGreaterThan(1);
    for (const page of pages) expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(WAITING_CARDS_PAGE_BYTES);
  });

  it("delivers up to the per-project cap, then fails instead of ending the list", () => {
    f.legacy(MAX_PENDING_CARDS_PER_PM);
    const full = readAll(f.ledger, f.pm.pm.id);
    expect(full.cards).toHaveLength(MAX_PENDING_CARDS_PER_PM);
    f.ask(f.pm.sessionId, "One more?");
    expect(codeOf(() => f.ledger.pendingCards(f.pm.pm.id))).toBe("conflict");
    const got = new Set<number | null>();
    let page = f.ledger.waitingCards(f.pm.pm.id, null);
    const overflow = codeOf(() => {
      for (;;) {
        for (const card of page.cards) got.add(card.askMessageId);
        if (page.next === null) return;
        page = f.ledger.waitingCards(f.pm.pm.id, page.next);
      }
    });
    expect(overflow).toBe("conflict");
    expect(got.size).toBe(MAX_PENDING_CARDS_PER_PM);
  });
});

/** The project a change can affect, using only what the change and the client's conversation list carry. */
function waitingPmOf(change: Change): PmId | null {
  switch (change.type) {
    case "project.updated": return change.data.waitingCardsChanged?.pmId ?? null;
    case "worker.ended": return change.data.pmId;
    case "router.item.created":
    case "router.item.updated": return change.data.item.kind === "decision" ? change.data.item.pmId : null;
    case "message.created":
    case "message.updated": return askOf(change.data.message) === null ? null
      : f.db.get<{ pm_id: number }>("SELECT pm_id FROM conversations WHERE id = ?", change.data.message.conversationId)!.pm_id;
    default: return null;
  }
}

describe("changes to cards without a chat message", () => {
  const appCard = () => {
    const { workerId } = f.sandboxed(true);
    f.requestApp(workerId, "com.apple.calculator");
    const { id, messageId } = f.ledger.snapshot().pendingAppApprovals![0]!;
    return { workerId, id, messageId };
  };
  const cases: Record<string, () => { messageId: number | null; settle: () => void }> = {
    "an answered question": () => {
      const { itemId, messageId } = f.ask(f.pm.sessionId, "Ship it?");
      return { messageId, settle: () => f.ledger.resolveRouterItem(itemId, { optionIndex: 0, clientId: "a" }) };
    },
    "a closed question": () => {
      const { itemId, messageId } = f.ask(f.pm.sessionId, "Ship it?");
      return { messageId, settle: () => f.hub("ask.close", { itemId }) };
    },
    "an approved sandbox": () => {
      const { approvalId } = f.sandboxed(false);
      return { messageId: f.ledger.snapshot().pendingSandboxApprovals![0]!.messageId, settle: () => f.ledger.decideSandboxApproval!(approvalId, { decision: "approve", clientId: "a" }) };
    },
    "a rejected sandbox": () => {
      const { approvalId } = f.sandboxed(false);
      return { messageId: f.ledger.snapshot().pendingSandboxApprovals![0]!.messageId, settle: () => f.ledger.decideSandboxApproval!(approvalId, { decision: "reject", clientId: "a" }) };
    },
    "a Worker ended before its sandbox decision": () => {
      const { workerId } = f.sandboxed(false);
      return { messageId: f.ledger.snapshot().pendingSandboxApprovals![0]!.messageId, settle: () => f.hub("worker.end", { workerId }) };
    },
    "an allowed app": () => { const card = appCard(); return { ...card, settle: () => f.ledger.decideAppApproval!(card.id, { decision: "allow", clientId: "a" }) }; },
    "a denied app": () => { const card = appCard(); return { ...card, settle: () => f.ledger.decideAppApproval!(card.id, { decision: "deny", clientId: "a" }) }; },
    "an app whose process exited": () => { const card = appCard(); return { ...card, settle: () => f.ledger.appApprovals.processEnded(f.sessionOf(card.workerId), "process") }; },
    "an app whose Worker ended": () => { const card = appCard(); return { ...card, settle: () => f.hub("worker.end", { workerId: card.workerId }) }; },
  };

  it.each(Object.keys(cases).flatMap(name => [[name, true], [name, false]] as const))("tells every client which project lost %s (message gone: %s)", (name, gone) => {
    f.legacy(60);
    const other = f.ledger.createPm({ name: "Other", persona: "" });
    const { messageId, settle } = cases[name]!();
    if (gone) deleteMessage(messageId!);
    const first = f.ledger.waitingCards(f.pm.pm.id, null);
    const before = readAll(f.ledger, f.pm.pm.id).cards.length;
    const seen: Change[][] = [[], []];
    const stop = seen.map(list => f.ledger.onChange(change => list.push(change)));
    try { settle(); } finally { for (const off of stop) off(); }

    for (const list of seen) {
      const scoped = list.filter(change => waitingPmOf(change) !== null);
      expect(new Set(scoped.map(waitingPmOf))).toEqual(new Set([f.pm.pm.id]));
      expect(scoped.at(-1)!.seq).toBeGreaterThan(first.seq);
      expect(list.filter(change => change.type === "project.updated" && change.data.waitingCardsChanged).length).toBeLessThanOrEqual(1);
    }
    if (!gone) expect(seen[0]!.some(change => change.type === "project.updated")).toBe(false);
    expect(first.next === null ? first.seq : f.ledger.waitingCards(f.pm.pm.id, first.next).seq).toBe(first.seq);
    const after = readAll(f.ledger, f.pm.pm.id);
    expect(after.cards).toHaveLength(before - 1);
    expect(after.pages[0]!.seq).toBeGreaterThan(first.seq);
    expect(f.ledger.waitingCards(other.pm.id, null).cards).toEqual([]);
  });

  it("does not republish a project while its manager is being archived", () => {
    deleteMessage(appCard().messageId!);
    const seen: Change[] = [];
    const stop = f.ledger.onChange(change => seen.push(change));
    try { f.ledger.archivePm(f.pm.pm.id); } finally { stop(); }
    expect(seen.some(change => change.type === "worker.ended")).toBe(true);
    expect(seen.some(change => change.type === "project.updated")).toBe(false);
  });
});
