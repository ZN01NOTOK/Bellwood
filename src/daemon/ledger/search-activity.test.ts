import { Worker } from "node:worker_threads";
import { expect, it, vi } from "vitest";
import type { HubArgs } from "../../shared/hub.ts";
import { createSessionStore } from "../store/session-store.ts";
import { createPmFrictionFixture } from "./pm-friction-fixture.ts";

it("keeps keyword pages fixed while sessions stream and rechecks edits in the same transaction", async () => {
  const { ledger, lin, db, clock, close } = createPmFrictionFixture();
  const store = createSessionStore(db);
  const send = vi.spyOn(Worker.prototype, "postMessage");
  const post = (text: string) => ledger.postUserMessage({ conversationId: lin.conversationId, clientId: text, text }).messageId;
  const tick = () => store.update(lin.sessionId, { lastEventAt: ++clock.now });
  const stream = () => {
    tick();
    ledger.applyDriverEvent(lin.sessionId, { type: "agent.text", text: "match later", uuid: String(++clock.now), at: clock.now });
  };
  async function run(args: HubArgs<"search">, write: () => void) {
    const gen = ledger.searchBatches!(lin.sessionId, args);
    let step = gen.next();
    expect(step.done).toBe(false);
    while (!step.done) {
      await step.value;
      write();
      step = gen.next();
    }
    return step.value;
  }
  try {
    const first = post("match A"), last = post("match B");
    const args = { keywords: ["match"], limit: 1 };
    const page = await run(args, stream);
    expect(page.data).toMatchObject({ total: 2, hits: [{ messageId: last }] });
    expect(page.text).toContain("新增");
    expect(send.mock.calls.some(([r]) => r.batch)).toBe(true);
    send.mockClear();
    const next = await run({ cursor: page.data.cursor! }, stream);
    expect(next.data).toMatchObject({ total: 2, hits: [{ messageId: first }], truncated: false });
    expect(next.text).toContain("新增");
    expect(send.mock.calls.some(([r]) => r.batch)).toBe(false);
    const fresh = (await run(args, tick)).data;
    expect(fresh.mode === "search" && fresh.total > 2).toBe(true);
    const sent = send.mock.calls.flatMap(([r]) => r.batch ?? []);
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.every(doc => doc.text === "match later")).toBe(true);
    await expect(run(args, () => db.transaction(() => {
      tick();
      db.run("UPDATE messages SET text='edited' WHERE id=?", first);
    }))).rejects.toThrow(/持续变化/);
    expect((await run({ keywords: ["edited"] }, tick)).data).toMatchObject({ total: 1, hits: [{ messageId: first }] });
    await expect(run({ cursor: page.data.cursor! }, tick)).rejects.toThrow(/记录有变化/);
  } finally { send.mockRestore(); close(); }
});
