import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import type { TurnSummary } from "../../../shared/turn.ts";
import { layout, mockChatLayout } from "../../chat-log-fixture.ts";
import { makeConversation, makeMessage, makeSession, makeToolMessage, makeUserMessage } from "../../test-utils.ts";
import { ChatLog, type ChatSource } from "./ChatLog.tsx";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete (Element.prototype as Partial<Element>).scrollTo;
});

it.each([["AB", false], ["BA", false], ["ABA", false], ["AB", true]] as const)("only the last scrolled activity restores the log after reply growth (%s, heading=%s)", async (order, heading) => {
  mockChatLayout();
  layout.rowPx = 500;
  const client = new QueryClient();
  const earlier: TurnSummary = {
    id: 1, sessionId: 1, conversationId: 1, cause: "input", status: "ended", outcome: "ok", stopSource: null, failureReason: null, parentTurnId: null,
    startedAt: 1, endedAt: 2001, durationMs: 2000, firstOutputId: 2, lastOutputId: 3, inputs: [{ messageId: 1, role: "opening", afterMessageId: null }], background: null,
  };
  const session = makeSession({ status: "running", activity: "working", activeTurnId: 2 });
  const checklist = [{ id: "step", title: "Compile", activeTitle: null, status: "in_progress" }];
  const plan = makeMessage({ id: 2, kind: "checklist", collapsed: true, text: "", meta: { checklist } });
  const messages = [makeUserMessage({ id: 1 }), heading ? plan : makeToolMessage({ id: 2 }), makeToolMessage({ id: 3 }), makeUserMessage({ id: 4 }), makeToolMessage({ id: 5 })];
  const chat = () => {
    const current: TurnSummary = { ...earlier, id: 2, status: "running", outcome: null, endedAt: null, durationMs: null,
      firstOutputId: 5, lastOutputId: messages.length, inputs: [{ ...earlier.inputs[0]!, messageId: 4 }] };
    const view = { conversation: makeConversation(), messages: [...messages], turns: [earlier, current], hasMore: false } as ChatSource["view"];
    const source = { view, session, pending: [], older: undefined, snapshotRev: 1, streams: undefined, loadOlder() {} };
    return <QueryClientProvider client={client}><ChatLog device="" source={source} /></QueryClientProvider>;
  };
  const view = render(chat());
  const outer = screen.getByRole("log");
  const current = outer.querySelector<HTMLButtonElement>('[data-work="now"] button')!;
  for (const button of outer.querySelectorAll("[data-work] button")) button.getBoundingClientRect = () => DOMRect.fromRect({ y: 20, height: 24 });
  await userEvent.click(outer.querySelector('[data-work="done"] button')!);
  await userEvent.click(current);
  const [earlierArea, runningArea] = screen.getAllByRole("region");
  const focused = heading ? screen.getByRole("button", { name: "Compile" }) : current;
  if (heading) {
    act(() => earlierArea!.focus());
    await userEvent.keyboard("{Tab}{Enter}");
    expect(earlierArea!.querySelector("button:focus-visible")).toBe(focused);
    focused.getBoundingClientRect = () => DOMRect.fromRect({ y: 55, height: 24 });
  }
  outer.scrollTop -= 100;
  const start = outer.scrollTop;
  let growth = 0;
  for (const area of [earlierArea!, runningArea!]) {
    Object.defineProperty(area, "scrollHeight", { value: 600 });
    area.getBoundingClientRect = () => DOMRect.fromRect({ y: start - outer.scrollTop + (area === runningArea ? 210 + growth : 50), height: 100 });
    area.querySelector("[data-activity]")!.getBoundingClientRect = () => DOMRect.fromRect({ y: area.getBoundingClientRect().top, height: 20 });
  }
  for (const [index, id] of [...order].entries()) {
    const area = id === "A" ? runningArea! : earlierArea!;
    area.scrollTop = index === 2 ? 160 : 80;
    fireEvent.scroll(area);
  }
  expect(focused).toHaveFocus();
  expect(outer.scrollTop).toBe(start);
  growth = 70;
  messages.push(makeMessage({ id: 6, text: "A longer reply" }));
  view.rerender(chat());
  expect(outer.scrollTop).toBe(start + (order.endsWith("A") ? growth : 0));
  expect(earlierArea!.scrollTop).toBe(80);
  expect(runningArea!.scrollTop).toBe(order === "ABA" ? 160 : 80);
});
