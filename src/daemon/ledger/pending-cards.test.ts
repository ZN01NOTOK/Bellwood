import { expect, it } from "vitest";
import { workerOpsFixture } from "./test-helpers.ts";

it("reads pre-Router PM questions by session key without reviving dismissed or orphaned cards", async () => {
  const f = workerOpsFixture();
  try {
    const insert = (key: string, meta: object) => f.db.run(
      `INSERT INTO messages (conversation_id, session_id, sender, kind, text, meta, dedupe_key, created_at, updated_at)
       VALUES (?, ?, 'agent', 'text', 'Legacy question', ?, ?, ?, ?)`,
      f.pm.conversation.id, f.pm.sessionId, JSON.stringify({ needsUser: true, ...meta }), `ask:${f.pm.sessionId}:${key}`, f.now(), f.now(),
    ).lastInsertRowid;
    const old = insert("old", {});
    insert("dismissed", { dismissed: true });
    insert("answered", { answered: true });
    insert("closed", { closed: true });
    insert("gate", { gateRef: { graphId: 123, nodeKey: "lost" } });
    insert("app", { appApprovalRef: { approvalId: 1 } });
    insert("sandbox", { sandboxApprovalRef: { approvalId: 1 } });
    insert("blocker", { blockerRef: { blockerId: 1 } });
    const current = f.hub("ask", { text: "New question", options: ["Yes", "No"] }).data.messageId;
    const orphan = f.hub("ask", { text: "Orphan", options: ["Yes", "No"] }).data.messageId;
    f.db.run("UPDATE messages SET meta = json_set(meta, '$.blockerRef.blockerId', 9) WHERE id = ?", orphan);
    expect(f.ledger.pendingCards(f.pm.pm.id).map(c => c.askMessageId).sort((a, b) => a - b)).toEqual([old, current]);
  } finally {
    await f.close();
  }
});
