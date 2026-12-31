import { act, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { App } from "./App.tsx";
import { StreamingReply } from "./components/StreamingReply.tsx";
import { createLiveStreamStore } from "./stream-store.ts";
import { FakeApi, FakeWebSocket, installFakeWebSocket, makeConvSnapshot, makePm, makeSession, makeSnapshot, makeUserMessage, openFirstConversation } from "./test-utils.ts";
import { isMathReady } from "./ui/formula.tsx";

const katex = vi.hoisted(() => ({ arrive: null as (() => void) | null }));
vi.mock("katex", async (original) => {
  await new Promise<void>((done) => { katex.arrive = done; });
  return original();
});

beforeAll(async () => { await import("./next/index.tsx"); });
beforeEach(() => {
  localStorage.clear();
  Object.defineProperty(document.documentElement, "clientWidth", { configurable: true, value: 390 });
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("pointer: coarse"), media: query, addEventListener() {}, removeEventListener() {} }));
});
afterEach(() => {
  Reflect.deleteProperty(document.documentElement, "clientWidth");
  vi.unstubAllGlobals();
});

/** Opens a conversation on the phone whose agent runs, and notes everything its reply shows. */
async function openPhone(streamingText?: string) {
  const snapshot = makeSnapshot({
    pms: [makePm({ id: 1, name: "Phone" })],
    conversations: [makeConvSnapshot([makeUserMessage({ id: 1, conversationId: 1, text: "Go" })], { conversation: { id: 1, pmId: 1, title: "Phone" } })],
    sessions: [makeSession({ sessionId: 10, conversationId: 1, pmId: 1, status: "running", activity: "working", step: { type: "text" }, ...(streamingText && { streamingText }) })],
  });
  openFirstConversation(snapshot);
  new FakeApi(snapshot).install();
  installFakeWebSocket();
  await act(async () => render(<App />));
  await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
  const ws = FakeWebSocket.last;
  act(() => ws.open());
  const log = await screen.findByRole("log");
  const reply = () => log.querySelector<HTMLElement>("[data-streaming]");
  const seen: string[] = [];
  new MutationObserver(() => seen.push(reply()?.textContent ?? "")).observe(log, { subtree: true, childList: true, characterData: true });
  let streamSeq = 0;
  const push = (delta: string) => act(() => ws.push({ type: "session.stream", sessionId: 10, conversationId: 1, streamSeq: ++streamSeq, mode: streamSeq === 1 ? "reset" : "append", delta }));
  const drawn = () => within(log).queryAllByRole("math").map((el) => el.getAttribute("aria-label"));
  return { reply, seen, push, drawn };
}

it("holds a whole formula in the first text of a reply until KaTeX comes", async () => {
  expect(isMathReady()).toBe(false);
  const { reply, seen, push, drawn } = await openPhone();
  await push("Result: $x^2$ holds.");
  expect(reply()!.textContent).toBe("Result:");
  await waitFor(() => expect(katex.arrive).not.toBeNull());
  await act(async () => katex.arrive!());
  await waitFor(() => expect(drawn()).toEqual(["x^2"]));
  expect(seen.filter((text) => text.includes("$"))).toEqual([]);
});

it("holds a formula that the first text of a reply only starts", async () => {
  const { reply, seen, push, drawn } = await openPhone();
  await push("Result: $x");
  expect(reply()!.textContent).toBe("Result:");
  await push("^2$ holds.");
  await waitFor(() => expect(drawn()).toEqual(["x^2"]));
  expect(seen.filter((text) => text.includes("$"))).toEqual([]);
});

it("shows the first text of a reply without a formula at once", async () => {
  const { reply, push } = await openPhone();
  await push("The plan is $5 per month and **more");
  expect(reply()!.textContent).toBe("The plan is $5 per month and more");
});

it("shows at once what a reply had written before the conversation opened", async () => {
  const { reply } = await openPhone("Result: $x");
  expect(reply()!.textContent).toBe("Result: $x");
});

const frame = (streamSeq: number, delta: string) => ({ type: "session.stream", sessionId: 10, conversationId: 1, streamSeq, mode: streamSeq === 1 ? "reset" : "append", delta }) as const;

it("shows at once what a stream had written before the list mounted, and what a recovery brings back", () => {
  const running = createLiveStreamStore();
  running.applyStreamEvent(frame(1, "Result: $x"));
  const joined = render(<StreamingReply source={{ id: 1, store: running }} />);
  expect(joined.container.textContent).toBe("Result: $x");

  const recovered = createLiveStreamStore();
  const { container } = render(<StreamingReply source={{ id: 1, store: recovered }} />);
  act(() => recovered.applyStreamEvent(frame(1, "Result: $x"), true));
  expect(container.textContent).toBe("Result: $x");
});

it("holds the formula of a second reply in the same place", () => {
  const store = createLiveStreamStore();
  store.applyStreamEvent(frame(1, "Result: $x"));
  const { container } = render(<StreamingReply source={{ id: 1, store }} />);
  act(() => store.clearConversation(1));
  act(() => store.applyStreamEvent({ ...frame(2, "Next: $y"), mode: "reset" }));
  expect(container.textContent).toBe("Next:");
});
