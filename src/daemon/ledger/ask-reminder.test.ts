import { afterEach, beforeEach, expect, it } from "vitest";
import { workerOpsFixture } from "./test-helpers.ts";

let f: ReturnType<typeof workerOpsFixture>;
beforeEach(() => { f = workerOpsFixture(); });
afterEach(() => f.close());
const post = (text: string) => f.ledger.postUserMessage({ conversationId: f.pm.conversation.id, clientId: text, text }).messageId;
const footer = (...ids: number[]) => f.ledger.deliverySuffix!(f.pm.sessionId, ids).agenda;

it("rechecks pending cards and acknowledges only the cards actually delivered", () => {
  const early = post("Hi");
  const card = f.hub("ask", { text: "Keep drafts?" }).data.messageId;
  expect(footer(early)?.askHints).toBeUndefined();
  const a = post("Something else");
  const b = post("Keep them");
  const notice = footer(a, b)!;
  expect(notice.text).toContain("Keep drafts?");
  expect(notice.askHints).toEqual([card]);
  expect(footer(a, b)).toEqual(notice);
  f.ledger.applyDriverEvent(f.pm.sessionId, { type: "message.delivered", messageIds: [a, b], agenda: { messageId: b, footer: notice }, at: f.now() });
  expect(footer(post("More"))?.askHints).toBeUndefined();
  expect(f.hub("ask.list", {}).text).toContain("Keep drafts?");
  f.ledger.applyDriverEvent(f.pm.sessionId, { type: "message.requeued", messageIds: [a, b], at: f.now() });
  expect(footer(a, b)?.askHints).toEqual([card]);
  f.ledger.answerAsk(card, { clientId: "click", note: "Yes" });
  expect(footer(a, b)?.askHints).toBeUndefined();
});

it("does not treat an unverified source as an owner", () => {
  f.hub("ask", { text: "Keep drafts?" });
  const id = post("Yes");
  expect(footer(id)?.askHints).toHaveLength(1);
  f.db.run("UPDATE messages SET meta=? WHERE id=?", JSON.stringify({ origin: { role: "guest" } }), id);
  expect(footer(id)?.askHints).toBeUndefined();
});

it("warns only on setting a status filter", () => {
  const event = { kind: "report", status: "problem" } as const;
  const added = f.hub("trigger.add", { name: "Check", body: "Read", event });
  expect(added.text).toContain("omit --status");
  const triggerId = added.data.trigger.id;
  expect(f.hub("trigger.edit", { triggerId, body: "Check" }).text).not.toContain("omit --status");
  expect(f.hub("trigger.edit", { triggerId, event: { ...event, nth: 2 } }).text).toContain("omit --status");
  expect(f.hub("trigger.edit", { triggerId, event: { kind: "report", nth: 2 } }).text).not.toContain("omit --status");
});

it("keeps pending questions off Worker briefs and unrelated PM sessions", () => {
  f.hub("ask", { text: "Private question" });
  const worker = f.hub("worker.start", { title: "Look", task: "Inspect", noWorktree: true }).data.worker;
  expect(f.ledger.deliverySuffix!(f.sessionOf(worker.id), [f.messageOf(worker.id)]).agenda).toBeUndefined();
  const other = f.ledger.createPm({ name: "Other", persona: "" });
  const id = f.ledger.postUserMessage({ conversationId: other.conversation.id, clientId: "other", text: "Yes" }).messageId;
  expect(f.ledger.deliverySuffix!(other.sessionId, [id]).agenda?.askHints).toBeUndefined();
});

it("limits each batch and retries only cards still waiting", () => {
  const cards = Array.from({ length: 11 }, (_, i) => f.hub("ask", { text: "Question " + i }).data.messageId);
  const id = post("Unrelated");
  expect(footer(id)?.askHints).toEqual(cards.slice(0, 10));
  expect(footer(id)?.text).toContain("hub ask list");
  f.ledger.answerAsk(cards[0]!, { clientId: "choice", note: "Yes" });
  expect(footer(id)?.askHints).toEqual(cards.slice(1));
});

const owner = { kind: "feishu", role: "owner", name: "Owner", mode: "shared", openId: "ou_owner", guestTier: "collaborator", context: [] };
const line = { name: "Owner", role: "owner", text: "Yes", at: 1 };

it.each([
  { origin: { ...owner, guestTier: undefined }, files: false, show: true },
  { origin: { ...owner, guestTier: undefined }, files: true, show: false },
  { origin: { ...owner, guestTier: "unknown" }, files: false, show: false },
  { origin: owner, files: true, show: false },
  { origin: { ...owner, guestTier: "chat_only" }, files: true, show: true },
  { origin: { ...owner, context: [line] }, files: false, show: true },
  { origin: { ...owner, context: [line, null] }, files: false, show: false },
  { origin: { ...owner, context: [line, { ...line, role: "guest" }] }, files: false, show: false },
])("checks the whole batch including file provenance %j", ({ origin, files, show }) => {
  const card = f.hub("ask", { text: "Private question" }).data.messageId;
  const first = post("First");
  const last = post("Last");
  const meta = { origin, ...(files && { attachments: [{ id: "a", name: "note", size: 1, mime: "text/plain", path: "/example" }] }) };
  f.db.run("UPDATE messages SET meta=? WHERE id=?", JSON.stringify(meta), first);
  const notice = footer(first, last);
  expect(notice?.askHints).toEqual(show ? [card] : undefined);
  expect((notice?.text ?? "").includes("Private question")).toBe(show);
  expect(footer(last)?.askHints).toEqual([card]);
});

it.each(["message.delivered", "message.processing"] as const)("checks earlier %s input before attaching a reminder to a follow-up", status => {
  const guest = post("Guest input");
  f.db.run("UPDATE messages SET meta=? WHERE id=?", JSON.stringify({ origin: { ...owner, role: "guest" } }), guest);
  const card = f.hub("ask", { text: "Private question" }).data.messageId;
  const last = post("Owner input");
  const emit = (type: typeof status) => f.ledger.applyDriverEvent(f.pm.sessionId, { type, messageIds: [guest], at: f.now() });
  emit("message.delivered");
  if (status === "message.processing") emit(status);
  expect(footer(last)?.askHints).toBeUndefined();
  expect(footer(last)?.text ?? "").not.toContain("Private question");
  f.db.run("UPDATE messages SET meta=? WHERE id=?", JSON.stringify({ origin: owner }), guest);
  expect(footer(last)?.askHints).toEqual([card]);
});

it("warns on serial pre-start status filters and leaves verified reviews alone", () => {
  const event = { kind: "before-worker-start", serial: 2 } as const;
  const added = f.hub("trigger.add", { name: "Compare", body: "Read", event: { ...event, status: "problem" } });
  expect(added.text).toContain("omit --status");
  const triggerId = added.data.trigger.id;
  expect(f.hub("trigger.edit", { triggerId, event }).text).not.toContain("omit --status");
  expect(f.hub("trigger.edit", { triggerId, event: { ...event, status: "done" } }).text).toContain("omit --status");
  const review = { kind: "review-result", status: "problem" } as const;
  expect(f.hub("trigger.add", { name: "Review", body: "Check", event: review }).text).not.toContain("omit --status");
});
