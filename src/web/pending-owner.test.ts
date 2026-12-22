import { afterEach, describe, expect, it, vi } from "vitest";
import type { StateSnapshot } from "../shared/index.ts";
import { UNLISTED_CONVERSATIONS_MAX } from "./limits.ts";
import { OSAKA, TOKYO, rig, secretSnapshot } from "./test-reads.ts";
import { changeOf, makeAttachment, makeConvSnapshot, makeMessage, makePm, makeProject, makeUserMessage, reachRemote } from "./test-utils.ts";

afterEach(() => vi.unstubAllGlobals());

const conversation = (id: number, pmId: number) =>
  makeConvSnapshot([makeMessage({ id: id * 10, conversationId: id }), makeUserMessage({ id: id * 10 + 1, conversationId: id, status: id === 1 ? "processing" : "failed" })], { conversation: { id, pmId } });
const pmOf = (id: number) => (id === 1 || id === 2 ? 1 : 2);
const path = (id: number, what: string) => `/d/${TOKYO}/api/conversations/${id}/${what}`;
const purge = (seq: number) => changeOf(seq, "conversation.purged", { conversationId: 1, purgedAt: 100 });

/** Conversations 1 and 2 belong to project 1, all others to project 2. */
async function opened() {
  const r = rig();
  let seq = 10;
  const listed = (ids: readonly number[], { pmIds = [1, 2], createdAt = 1 } = {}): StateSnapshot =>
    secretSnapshot("plan", {
      seq,
      pms: pmIds.map((id) => makePm({ id, createdAt: id === 1 ? createdAt : 1 })),
      projects: pmIds.map((id) => makeProject({ id, pmId: id })),
      conversations: ids.map((id) => conversation(id, pmOf(id))),
    });
  r.answer(`/d/${TOKYO}/api/state`, listed([1, 2, 3]));
  await r.start();
  for (const id of [TOKYO, OSAKA]) await reachRemote(r.socketOf(id));
  const hub = r.store.hub(TOKYO);
  const sync = async (ids: readonly number[], over: { pmIds?: number[]; createdAt?: number } = {}) => {
    seq++;
    r.answer(`/d/${TOKYO}/api/state`, listed(ids, over));
    r.socketOf(TOKYO).open();
    r.socketOf(TOKYO).push({ type: "resync" });
    await vi.waitFor(() => expect(hub.state.seq).toBe(seq));
  };
  /** Conversations 1 and 3 stay unlisted while more newer ones than are remembered come and go. */
  const crowdOut = async () => {
    await sync([2]);
    for (let next = 4; next < UNLISTED_CONVERSATIONS_MAX + 4; next += 50) await sync([2, ...Array.from({ length: 50 }, (_, i) => next + i)]);
    await sync([2]);
    expect(Object.keys(hub.state.unlisted ?? {})).toHaveLength(UNLISTED_CONVERSATIONS_MAX);
    expect(hub.state.unlisted).not.toHaveProperty("1");
    expect(hub.state.unlisted).not.toHaveProperty("3");
  };
  const push = (change: (seq: number) => ReturnType<typeof changeOf>) => {
    r.socketOf(TOKYO).open();
    r.socketOf(TOKYO).push(change(++seq));
  };
  const removeProject = (pmId = 1) => push((at) => changeOf(at, "pm.removed", { pmId }));
  const unsent = (id: number, device = TOKYO) => r.store.hub(device).state.pending.filter((message) => message.conversationId === id).map(({ text, phase, attachments }) => ({ text, phase, files: attachments.length }));
  const calls = (url: string) => vi.mocked(fetch).mock.calls.filter(([input]) => String(input) === url).length;
  const quiet = () => new Promise((resolve) => setTimeout(resolve, 20));
  /** Leaves a message with a file in conversation `id`, refused for a reason that a retry can fix. */
  const fail = async (id: number, text: string) => {
    r.answer(`/d/${TOKYO}/api/uploads?name=plan.txt`, makeAttachment());
    await hub.sendWithFiles(id, text, [new File(["x"], "plan.txt")]);
    (await r.take(path(id, "messages"))).reply({ error: "busy" }, 503);
    await vi.waitFor(() => expect(unsent(id)).toEqual([{ text, phase: "failed", files: 1 }]));
  };
  return { ...r, hub, sync, crowdOut, push, removeProject, unsent, calls, quiet, fail };
}

type Page = Awaited<ReturnType<typeof opened>>;

describe("an unsent message in a conversation no longer remembered as unlisted", () => {
  it.each<[string, (page: Page) => unknown]>([
    ["a live event removes its project", ({ removeProject }) => removeProject()],
    ["a snapshot no longer lists its project", ({ sync }) => sync([], { pmIds: [2] })],
    ["a snapshot lists another project under the same number", ({ sync }) => sync([1, 2], { createdAt: 2 })],
  ])("goes with its file when %s, and those of other projects stay", async (_how, remove) => {
    const page = await opened();
    const { hub, crowdOut, unsent, calls, quiet, fail } = page;
    for (const id of [1, 2, 3]) await fail(id, `for ${id}`);
    page.store.hub(OSAKA).send(1, "elsewhere");
    const [first] = hub.state.pending;
    await crowdOut();
    expect(hub.state.pending).toHaveLength(3);

    await remove(page);
    expect(unsent(1)).toEqual([]);
    expect(unsent(2)).toEqual([]);
    expect(unsent(3)).toEqual([{ text: "for 3", phase: "failed", files: 1 }]);
    expect(unsent(1, OSAKA)).toEqual([{ text: "elsewhere", phase: "sending", files: 0 }]);

    hub.retrySend(first!.clientId);
    await quiet();
    expect(calls(path(1, "messages"))).toBe(1);
  });

  it.each<[string, (page: Page) => unknown]>([
    ["a live event", ({ push }) => push(purge)],
    ["opening it", async ({ answer, hub }) => {
      answer(`/d/${TOKYO}/api/conversations/lookup?ids=1&workerIds=`, { conversations: [makeConvSnapshot([], { conversation: { id: 1, pmId: 1, purgedAt: 100 } })], sessions: [] });
      hub.ensureConversation(1);
      await vi.waitFor(() => expect(hub.state.conversations[1]).toBeDefined());
    }],
  ])("goes when %s tells that the conversation was cleaned up, and the rest of the project stays", async (_how, tell) => {
    const page = await opened();
    for (const id of [1, 2, 3]) await page.fail(id, `for ${id}`);
    await page.crowdOut();
    await tell(page);
    expect(page.unsent(1)).toEqual([]);
    for (const id of [2, 3]) expect(page.unsent(id)).toEqual([{ text: `for ${id}`, phase: "failed", files: 1 }]);
  });

  it("stays through lost connections, and can still be sent again", async () => {
    const { hub, crowdOut, sync, unsent, take, fail, socketOf } = await opened();
    await fail(1, "keep me");
    await crowdOut();
    const lost = socketOf(TOKYO);
    lost.drop();
    expect(hub.state.connection).toBe("reconnecting");
    await vi.waitFor(() => expect(socketOf(TOKYO)).not.toBe(lost), 5_000);
    await sync([2, 3]);
    expect(unsent(1)).toEqual([{ text: "keep me", phase: "failed", files: 1 }]);

    hub.retrySend(hub.state.pending[0]!.clientId);
    expect(unsent(1)).toEqual([{ text: "keep me", phase: "sending", files: 1 }]);
    (await take(path(1, "messages"))).reply({ error: "busy" }, 503);
    await vi.waitFor(() => expect(unsent(1)).toEqual([{ text: "keep me", phase: "failed", files: 1 }]));
  });
});

it("goes with any project of its computer when its own was never known, unless it is known by then", async () => {
  const { hub, sync, removeProject, unsent } = await opened();
  hub.send(98, "listed later");
  hub.send(99, "never listed");
  await sync([2, 98]);
  removeProject();
  expect(unsent(98)).toHaveLength(1);
  expect(unsent(99)).toEqual([]);
});

describe("what was still on its way when the project went", () => {
  it("does nothing to a new project under the same number when a retry answers late", async () => {
    const { hub, crowdOut, sync, unsent, take, calls, quiet, fail } = await opened();
    await fail(1, "old");
    await crowdOut();
    hub.retrySend(hub.state.pending[0]!.clientId);
    const late = await take(path(1, "messages"));
    void hub.stop(1).catch(() => {});
    expect(calls(path(1, "stop"))).toBe(1);
    await sync([1, 2], { createdAt: 2 });
    late.reply({ messageId: 7 });
    await quiet();
    expect(calls(path(1, "stop"))).toBe(1);
    expect(unsent(1)).toEqual([]);
  });

  it("keeps the owner of a message whose file was still uploading when its conversation was forgotten", async () => {
    const { hub, crowdOut, removeProject, unsent, take } = await opened();
    const sent = hub.sendWithFiles(1, "with a file", [new File(["x"], "plan.txt")]);
    const upload = await take(`/d/${TOKYO}/api/uploads?name=plan.txt`);
    await crowdOut();
    upload.reply(makeAttachment());
    await sent;
    removeProject(2);
    expect(unsent(1)).toEqual([{ text: "with a file", phase: "sending", files: 1 }]);
    removeProject();
    expect(unsent(1)).toEqual([]);
  });

  it.each([["before", 1], ["after", 0]] as const)("keeps the owner of a command that fails %s the project is removed", async (when, left) => {
    const { hub, crowdOut, removeProject, unsent, take } = await opened();
    const sent = hub.sendChecked(1, "/compact");
    const request = await take(path(1, "messages"));
    await crowdOut();
    if (when === "after") removeProject();
    request.reply({ error: "busy" }, 503);
    await sent;
    expect(unsent(1)).toHaveLength(left);
    if (when === "before") removeProject();
    expect(unsent(1)).toEqual([]);
  });

  it.each<[string, string[], (page: Page) => unknown]>([
    ["its project goes", ["a", "b", "c"], ({ removeProject }) => removeProject()],
    ["its conversation is cleaned up", ["a", "b", "c"], ({ push }) => push(purge)],
    ["another project goes", ["a", "b", "c", "d", "e"], ({ removeProject }) => removeProject(2)],
  ])("uploads and sends no more than it may once %s, also when its conversation was forgotten", async (_what, uploads, end) => {
    const page = await opened();
    const { hub, crowdOut, take, calls, quiet, unsent } = page;
    const upload = (name: string) => `/d/${TOKYO}/api/uploads?name=${name}`;
    const sent = hub.sendWithFiles(1, "with files", ["a", "b", "c", "d", "e"].map((name) => new File(["x"], name)));
    sent.catch(() => {});
    const out = await Promise.all(["a", "b", "c"].map((name) => take(upload(name))));
    await crowdOut();
    await end(page);
    for (const name of ["d", "e"]) page.answer(upload(name), makeAttachment({ id: name }));
    out.forEach((request, i) => request.reply(makeAttachment({ id: "abc"[i]! })));
    await quiet();
    expect(["a", "b", "c", "d", "e"].filter((name) => calls(upload(name)) > 0)).toEqual(uploads);
    const all = uploads.length === 5;
    expect(calls(path(1, "messages"))).toBe(all ? 1 : 0);
    expect(unsent(1)).toEqual(all ? [{ text: "with files", phase: "sending", files: 5 }] : []);
    if (all) await sent;
    else await expect(sent).rejects.toMatchObject({ code: "access_revoked" });
  });

  it.each([[true, {}], [false, { 21: "error" }]] as const)("marks a failed retry of a delivered message only while it is ours (removed: %s)", async (removed, marks) => {
    const { hub, sync, take, quiet } = await opened();
    void hub.retryMessage(21);
    const late = await take(`/d/${TOKYO}/api/messages/21/retry`);
    if (removed) await sync([1, 2], { createdAt: 2 });
    late.reply({ error: "busy" }, 503);
    await quiet();
    expect(hub.state.retry).toEqual(marks);
  });

  it.each<[string, (page: Page) => unknown]>([
    ["a delivered message", ({ hub }) => {
      void hub.stop(1).catch(() => {});
      hub.rewind(1, true);
    }],
    ["a message still being sent", async ({ hub, take }) => {
      hub.send(1, "wait");
      const sending = await take(path(1, "messages"));
      hub.rewind(1, true);
      sending.reply({ messageId: 7 });
    }],
  ])("takes %s back only while it is ours", async (_what, rewind) => {
    for (const [removed, times] of [[false, 1], [true, 0]] as const) {
      const page = await opened();
      await rewind(page);
      const stopping = await page.take(path(1, "stop"));
      await page.crowdOut();
      if (removed) await page.sync([1, 2], { createdAt: 2 });
      stopping.reply({ stopId: 1 });
      await page.quiet();
      expect(page.calls(path(1, "rewind"))).toBe(times);
    }
  });
});
