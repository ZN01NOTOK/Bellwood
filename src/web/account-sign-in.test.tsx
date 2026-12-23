import { act, renderHook, waitFor } from "@testing-library/react";
import { Activity } from "react";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import type { AccountStatusView } from "../shared/index.ts";
import { holdsLeaving } from "./leave-checks.ts";
import { invalidateAccount, queryClient, resetQueryClient } from "./query-client.ts";
import { manageReads } from "./read-cache.ts";
import { revokeReadScope } from "./read-scope.ts";
import { useAccount } from "./settings-model.ts";

const signedOut = (lastError: string | null = null): AccountStatusView => ({ state: "signed_out", lastError });
const signingIn = (left = 60_000): AccountStatusView => ({ state: "signing_in", userCode: "ABCD-EFGH", verificationUri: "https://example.test/device", expiresAt: Date.now() + left });
const login = { provider: "github", userId: "1", login: "alice" } as const;
const signedIn = { state: "signed_in", login, accountId: "github:1", relayUrl: "https://relay.example.test", relay: "connected", devices: [], approvals: [], centerPriority: [], feishuHolder: null } as unknown as AccountStatusView;
const awaiting: AccountStatusView = { state: "awaiting_approval", login, relay: "connected", approval: null };

beforeEach(resetQueryClient);
afterEach(() => {
  vi.unstubAllGlobals();
  resetQueryClient();
});

const settle = () => act(() => new Promise<void>((resolve) => { setTimeout(resolve, 5); }));

/** A window with one computer, whose account is on screen only while `page` is mounted. */
async function openWindow(account: AccountStatusView = signedOut(), options: Parameters<typeof renderHook>[1] = {}) {
  const daemon = { account, reads: 0, held: null as Promise<void> | null };
  let answer!: (response: Response | Error) => void;
  vi.stubGlobal("fetch", vi.fn(async (_: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === "POST") {
      return new Promise<Response>((resolve, reject) => { answer = (response) => (response instanceof Error ? reject(response) : resolve(response)); });
    }
    daemon.reads += 1;
    const now = daemon.account;
    await daemon.held;
    return Response.json(now);
  }));
  onTestFinished(manageReads(queryClient));
  renderHook(() => useAccount({ enabled: false }));
  const page = renderHook(() => useAccount(), options);
  await waitFor(() => expect(page.result.current.status).toEqual(account));
  return {
    daemon,
    page,
    ask: async () => {
      act(() => void page.result.current.signIn());
      await waitFor(() => expect(answer).toBeTypeOf("function"));
    },
    answer: async (response: Response | Error = Response.json(daemon.account)) => {
      answer(response);
      await settle();
    },
    /** The daemon says that the account has changed. */
    tell: async (next: AccountStatusView) => {
      daemon.account = next;
      void invalidateAccount(queryClient);
      await settle();
    },
  };
}
const isHeld = () => holdsLeaving("sign-in");
function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => { open = resolve; });
  return { opened, open };
}

it.each(["answer", "event"])("follows a sign-in after its page closed, with the %s first, and reads once for each change", async (first) => {
  const { daemon, page, ask, answer, tell } = await openWindow();
  await ask();
  page.unmount();
  expect(isHeld()).toBe(true);
  const code = signingIn();
  if (first === "event") await tell(code);
  await answer(Response.json(code));
  expect(isHeld()).toBe(true);
  if (first === "answer") await tell(code);
  expect([isHeld(), daemon.reads]).toEqual([true, 2]);
  await tell(signedOut());
  expect([isHeld(), daemon.reads]).toEqual([false, 3]);
});

it.each([["is cancelled", signedOut()], ["fails", signedOut("denied")], ["succeeds", signedIn], ["waits for an approval", awaiting]])("lets go once it %s, and then reads no more", async (_, end) => {
  const { daemon, page, ask, answer, tell } = await openWindow();
  await ask();
  await answer(Response.json(signingIn()));
  page.unmount();
  expect(isHeld()).toBe(true);
  await tell(end);
  expect(isHeld()).toBe(false);
  const { reads } = daemon;
  await tell(end);
  expect(daemon.reads).toBe(reads);
});

it("holds while what overtook the answer is still read", async () => {
  const { daemon, page, ask, answer, tell } = await openWindow();
  await ask();
  page.unmount();
  const { opened, open } = gate();
  daemon.held = opened;
  await tell(signingIn());
  await answer();
  expect(isHeld()).toBe(true);
  open();
  await settle();
  expect(isHeld()).toBe(true);
  await tell(signedOut());
  expect(isHeld()).toBe(false);
});

it("does not hold after a refusal, and reads nothing more", async () => {
  const { daemon, page, ask, answer, tell } = await openWindow();
  await ask();
  page.unmount();
  await answer(Response.json({ error: "no relay" }, { status: 400 }));
  await tell(signedOut());
  expect([isHeld(), daemon.reads]).toEqual([false, 1]);
});

it.each(["before", "after"])("still notices one that began %s its answer was lost", async (when) => {
  const { page, ask, answer, tell } = await openWindow();
  await ask();
  page.unmount();
  if (when === "before") await tell(signingIn());
  await answer(new TypeError("Failed to fetch"));
  expect(isHeld()).toBe(when === "before");
  if (when === "after") await tell(signingIn());
  expect(isHeld()).toBe(true);
  await tell(signedOut());
  expect(isHeld()).toBe(false);
});

it.each([["nobody", signedOut()], ["somebody", signedIn]])("reads nothing for a closed page while %s is signed in", async (_, account) => {
  const { daemon, page, tell } = await openWindow(account);
  page.unmount();
  for (let i = 0; i < 3; i += 1) await tell(account);
  expect([isHeld(), daemon.reads]).toEqual([false, 1]);
});

it("never takes a late answer over a newer account, or for one after this browser was signed out", async () => {
  const newer = await openWindow();
  await newer.ask();
  newer.page.unmount();
  await newer.tell(signedIn);
  await newer.answer(Response.json(signingIn()));
  expect(isHeld()).toBe(false);
  expect(queryClient.getQueryData(["account"])).toEqual(signedIn);

  resetQueryClient();
  const ended = await openWindow();
  await ended.ask();
  ended.page.unmount();
  act(() => revokeReadScope({ kind: "session" }));
  expect(isHeld()).toBe(false);
  const { reads } = ended.daemon;
  await ended.answer(Response.json(signingIn()));
  expect([isHeld(), ended.daemon.reads, queryClient.getQueryData(["account"])]).toEqual([false, reads, undefined]);
});

it("lets a slow older read bring nothing back", async () => {
  const { daemon, page, ask, answer, tell } = await openWindow();
  await ask();
  await answer(Response.json(signingIn()));
  page.unmount();
  const { opened, open } = gate();
  daemon.held = opened;
  await tell(signingIn());
  daemon.held = null;
  await tell(signedOut());
  open();
  await settle();
  expect(isHeld()).toBe(false);
});

it("is not left busy by an answer that came while its page was hidden", async () => {
  let mode: "visible" | "hidden" = "visible";
  const { page, ask, answer } = await openWindow(signedOut(), { wrapper: ({ children }) => <Activity mode={mode}>{children}</Activity> });
  const show = (next: typeof mode) => { mode = next; page.rerender(); };
  await ask();
  show("hidden");
  await answer(Response.json({ error: "no relay" }, { status: 400 }));
  show("visible");
  await settle();
  expect([page.result.current.busy, page.result.current.error]).toEqual([null, expect.anything()]);
});
