import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { MemoryFileDetail, PersonaView } from "../shared/index.ts";
import { ApiError, createClient } from "./client.ts";
import { LOCAL_DEVICE } from "./devices.ts";
import { commitMemoryFileWrite, memoryFileQueryKey } from "./memory-model.ts";
import { personaQueryKey } from "./pm-persona.ts";
import { PROVIDERS_QUERY_KEY } from "./provider-auth-flow.ts";
import { ACCOUNT_QUERY_KEY, claimQueryTicket, commitQueryTicket, completedWorkKey, guardedQueryFn, releaseQueryGeneration } from "./query-client.ts";
import { retainedRead, sendForRead } from "./data-view.ts";
import { OSAKA, SELF, TOKYO, device, print, rig, secretSnapshot, signedIn } from "./test-reads.ts";
import { changeOf, makeConvSnapshot, makeMessage, makePersonaView, makeWorkerConversation, reachRemote } from "./test-utils.ts";

const file = (body: string): MemoryFileDetail => ({ path: "index.md", body, bytes: body.length, updatedAt: 1, rev: "1" }) as unknown as MemoryFileDetail;
const owner = { kind: "pm", pmId: 1 } as const;

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("tickets and guarded reads", () => {
  it("never reissues a number after the entry was dropped, so an old write cannot pass as a new one", () => {
    const qc = new QueryClient();
    const old = claimQueryTicket(qc, "providers:tokyo");
    releaseQueryGeneration(qc, "providers:tokyo");
    claimQueryTicket(qc, "providers:tokyo");
    expect(commitQueryTicket(qc, "providers:tokyo", old)).toBe(false);
  });

  it("re-reads instead of returning a superseded first response when nothing is cached", async () => {
    const qc = new QueryClient();
    const key = PROVIDERS_QUERY_KEY("tokyo");
    const answers: ((value: string) => void)[] = [];
    const read = guardedQueryFn(qc, "providers:tokyo", key, () => new Promise<string>((resolve) => answers.push(resolve)));
    const result = read();
    claimQueryTicket(qc, "providers:tokyo");
    releaseQueryGeneration(qc, "providers:tokyo");
    answers[0]!("before the write");
    await vi.waitFor(() => expect(answers).toHaveLength(2));
    answers[1]!("after the write");
    expect(await result).toBe("after the write");
  });
});

describe("revoked computers", () => {
  it("clears a removed computer's cached reads and leaves the others untouched", async () => {
    const { qc, store, start } = rig();
    await start();
    qc.setQueryData(PROVIDERS_QUERY_KEY(TOKYO), { secret: true });
    qc.setQueryData(completedWorkKey(TOKYO, 1), { secret: true });
    qc.setQueryData(completedWorkKey(OSAKA, 1), { kept: true });
    qc.setQueryData(completedWorkKey(LOCAL_DEVICE, 1), { kept: true });
    const osaka = store.getSnapshot().devices[2];
    const osakaWork = qc.getQueryData(completedWorkKey(OSAKA, 1));

    store.setDevices([device(SELF), device(OSAKA)]);

    expect(qc.getQueryData(PROVIDERS_QUERY_KEY(TOKYO))).toBeUndefined();
    expect(qc.getQueryData(completedWorkKey(TOKYO, 1))).toBeUndefined();
    expect(qc.getQueryData(completedWorkKey(OSAKA, 1))).toBe(osakaWork);
    expect(qc.getQueryData(completedWorkKey(LOCAL_DEVICE, 1))).toEqual({ kept: true });
    expect(store.getSnapshot().devices[1]).toBe(osaka);
  });

  it("rejects a write that answers after the same computer was removed and paired again", async () => {
    const { qc, store, take, start, socketOf } = rig();
    await start();
    await reachRemote(socketOf(TOKYO));
    const client = createClient(TOKYO);
    const save = client.putMemoryFile(owner, "index.md", { body: "old", rev: null } as never).then((res) => {
      commitMemoryFileWrite(qc, TOKYO, owner, file("old owner"), 9);
      return res;
    });
    const settled = expect(save).rejects.toMatchObject({ code: "access_revoked" });
    const request = await take(`/d/${TOKYO}/api/memory/pm:1/files/index.md`);

    store.setDevices([device(SELF), device(OSAKA)]);
    store.setDevices([device(SELF), device(TOKYO), device(OSAKA)]);
    request.reply({ file: file("old owner"), totalBytes: 9 });

    await settled;
    expect(qc.getQueryData(memoryFileQueryKey(TOKYO, owner, "index.md"))).toBeUndefined();
  });

  it("starts over when a computer keeps its id but its fingerprint changes", async () => {
    const { store, hold, take, start, viewOf } = rig();
    await start();
    hold(`/d/${TOKYO}/api/state`);
    store.setDevices([device(SELF), device(TOKYO, { fingerprint: print("c") }), device(OSAKA)]);
    expect(viewOf(TOKYO)?.state.pms).toEqual([]);
    expect(viewOf(TOKYO)?.state.phase).toBe("loading");
    (await take(`/d/${TOKYO}/api/state`)).reply(secretSnapshot("new tokyo"));
    await vi.waitFor(() => expect(viewOf(TOKYO)?.state.pms[0]?.name).toBe("new tokyo"));
  });

  it("drops a computer's content when it refuses us, and ignores a refusal sent to the earlier pairing", async () => {
    const { store, answer, hold, take, start, socketOf, viewOf } = rig();
    await start();
    const late = createClient(TOKYO).fetchQuota().catch((err: unknown) => err);
    const refusal = await take(`/d/${TOKYO}/api/quota`);

    answer(`/d/${TOKYO}/api/state`, { code: "peer_unauthorized", error: "no" }, 401);
    socketOf(TOKYO).open();
    socketOf(TOKYO).push({ type: "resync" });
    await vi.waitFor(() => expect(viewOf(TOKYO)?.state.phase).toBe("unauthorized"));
    expect(viewOf(TOKYO)?.state.pms).toEqual([]);
    expect(viewOf(TOKYO)?.state.conversations).toEqual({});
    expect(viewOf(OSAKA)?.state.pms[0]?.name).toBe("osaka plan");

    answer(`/d/${TOKYO}/api/state`, secretSnapshot("tokyo again"));
    store.setDevices([device(SELF), device(TOKYO), device(OSAKA)]);
    await vi.waitFor(() => expect(viewOf(TOKYO)?.state.pms[0]?.name).toBe("tokyo again"));
    refusal.reply({ code: "peer_unauthorized", error: "no" }, 401);
    await late;
    expect(viewOf(TOKYO)?.state.pms[0]?.name).toBe("tokyo again");
    hold(`/d/${TOKYO}/api/state`);
  });
});

describe("revoked projects and accounts", () => {
  it("does not bring back a removed project through a Worker lookup that was already in flight", async () => {
    const { store, answer, take, start, socketOf, viewOf } = rig();
    await start();
    socketOf(TOKYO).open();
    void store.hub(TOKYO).ensureWorkers([7]);
    const path = `/d/${TOKYO}/api/conversations/lookup?ids=&workerIds=7`;
    const lookup = await take(path);
    answer(path, { conversations: [], sessions: [] });
    socketOf(TOKYO).push(changeOf(11, "pm.removed", { pmId: 1 }));
    lookup.reply({ conversations: [makeConvSnapshot([makeMessage({ id: 5, conversationId: 9, text: "tokyo secret" })], { conversation: makeWorkerConversation({ id: 9, pmId: 1 }) })], sessions: [] });
    await vi.waitFor(() => expect(viewOf(TOKYO)?.state.pms).toEqual([]));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(viewOf(TOKYO)?.state.conversations).toEqual({});
  });

  it("clears every remote computer when the account changes, and keeps this computer's projects", async () => {
    const { qc, hold, start, viewOf } = rig();
    await start();
    qc.setQueryData(ACCOUNT_QUERY_KEY, signedIn("acct_a"));
    qc.setQueryData(completedWorkKey(TOKYO, 1), { secret: true });
    hold("/api/devices");
    qc.setQueryData(ACCOUNT_QUERY_KEY, signedIn("acct_b"));
    await vi.waitFor(() => expect(viewOf(TOKYO)).toBeUndefined());
    expect(qc.getQueryData(completedWorkKey(TOKYO, 1))).toBeUndefined();
    expect(viewOf(LOCAL_DEVICE)?.state.pms[0]?.name).toBe("local plan");
  });

  it("clears everything when this browser's sign-in ends, including reads still in flight", async () => {
    const { qc, answer, take, start, store } = rig();
    await start();
    const observer = new QueryObserver(qc, { queryKey: completedWorkKey(LOCAL_DEVICE, 1), queryFn: () => createClient(null).fetchCompletedWork(1, null) });
    onTestFinished(observer.subscribe(() => {}));
    const read = await take("/api/pms/1/completed");
    answer("/api/quota", { code: "unauthorized", error: "no" }, 401);
    await createClient(null).fetchQuota().catch(() => {});
    read.reply({ items: ["secret"], total: 1, next: null });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(observer.getCurrentResult().data).toBeUndefined();
    expect(store.getSnapshot().devices).toHaveLength(1);
    expect(store.getSnapshot().devices[0]!.state).toMatchObject({ phase: "unauthorized", pms: [], conversations: {} });
  });
});

describe("a confirmed refusal sticks", () => {
  const generation = `persona:${TOKYO}`;
  const path = `/d/${TOKYO}/api/pms/1/persona`;
  const key = personaQueryKey(TOKYO, 1);

  async function opened() {
    const r = rig();
    await r.start();
    const options = {
      queryKey: key,
      queryFn: guardedQueryFn(r.qc, generation, key, () => createClient(TOKYO).fetchPersona(1)),
      ...retainedRead<PersonaView>(),
    };
    const open = () => {
      const observer = new QueryObserver(r.qc, options);
      const seen: unknown[] = [];
      const close = observer.subscribe(({ data }) => seen.push(data));
      onTestFinished(close);
      return { observer, seen, close, first: observer.getCurrentResult().data };
    };
    r.answer(path, makePersonaView({ text: "tokyo secret" }));
    const page = open();
    await vi.waitFor(() => expect(page.observer.getCurrentResult().data?.text).toBe("tokyo secret"));
    const osaka = makePersonaView({ text: "osaka" });
    r.qc.setQueryData(personaQueryKey(OSAKA, 1), osaka);
    return { ...r, open, page, osaka };
  }

  it.each([
    ["the computer refuses us", 401, "peer_unauthorized"],
    ["this resource is refused", 403, "forbidden"],
    ["this resource is gone", 404, "not_found"],
  ])("when %s, no later failure, reopening or late answer brings it back; only a new successful read does", async (_case, status, code) => {
    const { qc, store, answer, hold, take, open, page, osaka } = await opened();
    hold(path);
    const late = sendForRead(qc, { queryKey: key }, () => createClient(TOKYO).fetchPersona(1), (view) => qc.setQueryData(key, view)).catch((err: unknown) => err);
    const lateAnswer = await take(path);

    answer(path, { code, error: "no" }, status);
    await page.observer.refetch();
    expect(page.observer.getCurrentResult().data).toBeUndefined();

    answer(path, { error: "busy" }, 503);
    await page.observer.refetch();
    expect(page.observer.getCurrentResult()).toMatchObject({ data: undefined, status: "error" });
    page.close();
    const again = open();
    expect(again.first).toBeUndefined();
    await vi.waitFor(() => expect(again.observer.getCurrentResult().fetchStatus).toBe("idle"));

    lateAnswer.reply(makePersonaView({ text: "tokyo secret" }));
    expect(await late).toMatchObject({ code: "access_revoked" });
    expect(qc.getQueryData(key)).toBeUndefined();
    expect(again.seen.some((data) => data !== undefined)).toBe(false);

    answer(path, makePersonaView({ text: "allowed again" }));
    await again.observer.refetch();
    expect(again.observer.getCurrentResult().data?.text).toBe("allowed again");
    expect(qc.getQueryData(personaQueryKey(OSAKA, 1))).toBe(osaka);
    expect(store.getSnapshot().devices.find((d) => d.key === OSAKA)?.state.pms[0]?.name).toBe("osaka plan");
  });

  it.each([
    ["a busy server", 503, {}],
    ["an unreachable computer", 502, { code: "device_offline" }],
    ["a write-only refusal", 403, { code: "forbidden_peer" }],
  ])("keeps what was readable through %s and a reopen", async (_case, status, body) => {
    const { answer, page, open } = await opened();
    const before = page.observer.getCurrentResult().data;
    answer(path, { error: "no", ...body }, status);
    await page.observer.refetch();
    expect(page.observer.getCurrentResult().data).toBe(before);
    page.close();
    expect(open().first).toBe(before);
  });

  it("clears content that was refused even when its query did not ask to be kept", async () => {
    const { qc, start, take } = rig();
    await start();
    const observer = new QueryObserver(qc, { queryKey: key, initialData: makePersonaView({ text: "tokyo secret" }), queryFn: () => createClient(TOKYO).fetchPersona(1) });
    onTestFinished(observer.subscribe(() => {}));
    (await take(path)).reply({ code: "forbidden", error: "no" }, 403);
    await vi.waitFor(() => expect(observer.getCurrentResult().error).toBeInstanceOf(ApiError));
    expect(observer.getCurrentResult().data).toBeUndefined();
  });
});

describe("one computer read under several identities", () => {
  const path = `/d/${TOKYO}/api/feishu`;
  const status = (chat: string) => ({ state: "connected", chats: [chat] });
  interface Identity { id: string; account?: string | null; fingerprint?: ReturnType<typeof print> | null; lifetime?: "keep" | "legacy" }
  const keyOf = ({ id, account = "acct_a", fingerprint = print("b"), lifetime = "keep" }: Identity) => ["feishu-status", id, account, id, fingerprint, lifetime] as const;

  function pages() {
    const r = rig();
    r.answer(path, status("tokyo group"));
    r.answer(`/d/${OSAKA}/api/feishu`, status("osaka group"));
    r.answer("/api/feishu", status("local group"));
    r.qc.setQueryData(ACCOUNT_QUERY_KEY, signedIn("acct_a"));
    const open = (identity: Identity) => {
      const observer = new QueryObserver<unknown>(r.qc, {
        queryKey: keyOf(identity),
        queryFn: () => createClient(identity.id || null).fetchFeishuStatus(),
        ...(identity.lifetime === "legacy" ? { gcTime: 0 } : { staleTime: 0 }),
      });
      const close = observer.subscribe(() => {});
      onTestFinished(close);
      const data = () => observer.getCurrentResult().data;
      return { observer, close, data, first: data(), loaded: () => vi.waitFor(() => expect(data()).toBeDefined()) };
    };
    return { ...r, open };
  }

  it("leaves another identity on the same computer alone when only one reading is refused", async () => {
    const { hold, answer, take, start, open } = pages();
    await start();
    hold("/api/feishu");
    // While a page loads, this computer is first known without its account, id or fingerprint.
    const early = open({ id: LOCAL_DEVICE, account: null, fingerprint: null, lifetime: "legacy" });
    const late = await take("/api/feishu");
    answer("/api/feishu", status("local group"));
    const known = open({ id: LOCAL_DEVICE });
    await known.loaded();
    const before = known.data();
    late.reply({ code: "forbidden", error: "no" }, 403);
    await vi.waitFor(() => expect(early.observer.getCurrentResult().status).toBe("error"));
    expect(known.data()).toBe(before);
  });

  it("tells an open page that the computer refused it, and reads again once the computer lets us back in", async () => {
    const { store, answer, start, open } = pages();
    await start();
    const page = open({ id: TOKYO });
    await page.loaded();
    const reopened = open({ id: TOKYO });
    await Promise.all([page.loaded(), reopened.loaded()]);
    answer(`/d/${TOKYO}/api/state`, { code: "peer_unauthorized", error: "no" }, 401);
    answer(path, { code: "peer_unauthorized", error: "no" }, 401);
    await page.observer.refetch();
    for (const { observer } of [page, reopened]) {
      expect(observer.getCurrentResult()).toMatchObject({ data: undefined, status: "error", fetchStatus: "idle", error: { code: "peer_unauthorized" } });
    }
    answer(`/d/${TOKYO}/api/state`, secretSnapshot("tokyo again"));
    answer(path, status("allowed again"));
    store.setDevices([device(SELF), device(TOKYO), device(OSAKA)]);
    await Promise.all([page.loaded(), reopened.loaded()]);
    expect([page.data(), reopened.data()]).toEqual([status("allowed again"), status("allowed again")]);
    expect([page, reopened].map(({ observer }) => observer.getCurrentResult().isFetchedAfterMount)).toEqual([true, true]);
  });

  it("asks this computer again for what it holds for the account when the account changes", async () => {
    const { qc, answer, start, open } = pages();
    await start();
    const page = open({ id: LOCAL_DEVICE });
    await page.loaded();
    const reopened = open({ id: LOCAL_DEVICE });
    await vi.waitFor(() => expect(reopened.observer.getCurrentResult().isFetchedAfterMount).toBe(true));
    answer("/api/feishu", status("next account"));
    qc.setQueryData(ACCOUNT_QUERY_KEY, signedIn("acct_b"));
    expect(page.data()).toBeUndefined();
    await page.loaded();
    expect(page.data()).toEqual(status("next account"));
    expect(reopened.observer.getCurrentResult()).toMatchObject({ data: status("next account"), isFetchedAfterMount: true });
  });
});
