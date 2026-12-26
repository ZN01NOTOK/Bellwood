import { act, fireEvent, render, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { emptyRouterSlice, type RouterDecisionItem, type TaskGraph } from "../shared/index.ts";
import { MOBILE_SHELL_QUERY } from "./useMediaQuery.ts";
import { App } from "./App.tsx";
import { StepUserActionCard } from "./components/GraphActions.tsx";
import { getDecisionDraft } from "./decision-drafts.ts";
import { revokeReadScope } from "./read-scope.ts";
import { FakeApi, FakeWebSocket, installFakeNotification, installFakeWebSocket, makeConvSnapshot, makeMessage, makePm, makeProject, makeSnapshot, makeWorkerConversation } from "./test-utils.ts";

const ask = (id: number, conversationId: number) => makeMessage({ id, conversationId, text: `Question ${id}?`, meta: { needsUser: true, options: ["Yes", "No"] } });
const decision: RouterDecisionItem = {
  id: 101, kind: "decision", status: "pending", pmId: 1, projectId: 1, conversationId: 1, question: "Release now?", context: "", options: ["Yes", "No"], askMessageId: null, resolution: null, createdAt: 1, updatedAt: 1,
};

beforeEach(() => {
  localStorage.clear();
  installFakeNotification("granted");
  Element.prototype.scrollIntoView = () => {};
});
afterEach(() => {
  window.history.replaceState(null, "", "/");
  vi.unstubAllGlobals();
  Reflect.deleteProperty(Element.prototype, "scrollIntoView");
});

const removed = (pmId: number) => ({ kind: "project", device: "", pmId, projectIds: [pmId], conversationIds: [] }) as const;

/** An answer whose owner the card did not name would go with either project. */
function expectOwnedByProject1(key: string) {
  expect(getDecisionDraft(key)).toBe("typed");
  act(() => revokeReadScope(removed(2)));
  expect(getDecisionDraft(key)).toBe("typed");
  act(() => revokeReadScope(removed(1)));
  expect(getDecisionDraft(key)).toBe("");
}

const type = async (card = "body") => {
  const input = await waitFor(() => within(document.querySelector<HTMLElement>(card)!).getByRole("textbox", { name: "Your reply" }));
  fireEvent.change(input, { target: { value: "typed" } });
};

it.each([
  ["a conversation", "#/c/1", "[data-message-id='3']", "ask:local:3"],
  ["a Worker's conversation", "#/w/30", "[data-message-id='33']", "ask:local:33"],
  ["the Router", "#/router", "article", "item:local:101"],
])("keeps a mobile card answer typed in %s with the project it belongs to", async (_where, hash, card, key) => {
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === MOBILE_SHELL_QUERY, media: query, addEventListener() {}, removeEventListener() {} }));
  window.history.replaceState(null, "", `/${hash}`);
  new FakeApi(makeSnapshot({
    pms: [makePm({ id: 1 }), makePm({ id: 2 })],
    projects: [makeProject({ id: 1, pmId: 1, conversationId: 1 }), makeProject({ id: 2, pmId: 2, conversationId: 2 })],
    conversations: [
      makeConvSnapshot(hash === "#/router" ? [] : [ask(3, 1)], { conversation: { id: 1, pmId: 1 } }),
      makeConvSnapshot([], { conversation: { id: 2, pmId: 2 } }),
      makeConvSnapshot([ask(33, 30)], { conversation: makeWorkerConversation({ id: 30, pmId: 1 }), workerId: 30 }),
    ],
    router: { ...emptyRouterSlice(), items: hash === "#/router" ? [decision] : [] },
  })).install();
  installFakeWebSocket();
  render(<App />);
  await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
  act(() => FakeWebSocket.last.open());
  await type(card);
  expect(document.querySelector(card)?.closest('[data-shell="mobile"]')).not.toBeNull();
  expectOwnedByProject1(key);
});

it("keeps an answer typed into a step of a task graph with the project it belongs to", async () => {
  const node = { key: "ship", title: "Ship", status: "waiting", waitingFor: "user", gateQuestion: "Ship?", gateOptions: [], gateSummaryMd: null, gateRecommended: null, gateAskMessageId: null, artifact: null, workerIds: [], activeWorkerId: null };
  const graph = { id: 7, pmId: 1, projectId: 1, title: "Release", status: "active", nodes: [node], edges: [] } as unknown as TaskGraph;
  render(<StepUserActionCard graph={graph} node={graph.nodes[0]!} />);
  await type();
  expectOwnedByProject1("gate:local:7:ship");
});
