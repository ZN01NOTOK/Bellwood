import { act, render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { bundledModelCatalog, type Message, type ModelCatalog } from "../../shared/index.ts";
import type { TurnSummary } from "../../shared/turn.ts";
import { defaultLookOf } from "../../shared/slimes.ts";
import { makeMessage, makeSystemMessage, makeToolMessage, makeUserMessage } from "../test-utils.ts";
import { MessageList } from "./MessageList.tsx";
import type { AgentIdentity, MessageActions } from "./Messages.tsx";
import { continuableTurn, inputSpent, resumeVendors, type ResumeContext } from "./RetryMenu.tsx";

const QUOTA = "API Error: 429 rate_limit_error: You have hit your limit";
const pm: AgentIdentity = { name: "Lin", look: defaultLookOf(1) };

function summary(over: Partial<TurnSummary> & Pick<TurnSummary, "id">): TurnSummary {
  return {
    sessionId: 1,
    conversationId: 1,
    cause: "input",
    status: "ended",
    outcome: "failed",
    stopSource: null,
    failureReason: QUOTA,
    parentTurnId: null,
    startedAt: 10_000,
    endedAt: 20_000,
    durationMs: 10_000,
    firstOutputId: 2,
    lastOutputId: 3,
    inputs: [{ messageId: 1, role: "opening", afterMessageId: null }],
    background: null,
    ...over,
  };
}

function resumeOf(over: Partial<ResumeContext> = {}): ResumeContext {
  return { current: "claude", fallback: "codex", spent: () => false, continueTurn: vi.fn(() => Promise.resolve()), ...over };
}

function view(
  messages: Message[],
  { turns, resume, onRetryMessage = vi.fn(), vendorOf = () => "claude" }: { turns?: TurnSummary[]; resume?: ResumeContext; onRetryMessage?: MessageActions["onRetryMessage"]; vendorOf?: MessageActions["vendorOf"] } = {},
) {
  const actions: MessageActions = {
    retry: {},
    onOpenWorker: () => {},
    onRetryMessage,
    onRevertPersona: () => Promise.resolve(),
    vendorOf,
    ...(resume !== undefined && { resume }),
  };
  return render(
    <MessageList messages={messages} turns={turns} pending={[]} agentOf={() => pm} hasMore={false} older={undefined} onLoadOlder={() => {}} onRetry={() => {}} actions={actions} />,
  );
}

const catalog = (vendor: ModelCatalog["vendor"], availability: ModelCatalog["availability"]): ModelCatalog => ({ ...bundledModelCatalog(vendor), availability });

describe("resume helpers", () => {
  it("lists usable providers other than the current one, with the Fallback first", () => {
    const catalogs = [catalog("claude", "available"), catalog("agy", "available"), catalog("codex", "available"), catalog("kimi", "signed_out")];
    expect(resumeVendors(catalogs, "claude", "codex")).toEqual(["codex", "agy"]);
    expect(resumeVendors(catalogs, "claude", "kimi")).toEqual(["agy", "codex"]);
    expect(resumeVendors(catalogs, "claude", null)).toEqual(["agy", "codex"]);
  });

  it("treats a message as spent once the latest turn that took it produced output", () => {
    expect(inputSpent([summary({ id: 1 })], 1)).toBe(true);
    expect(inputSpent([summary({ id: 1, firstOutputId: null })], 1)).toBe(false);
    expect(inputSpent([summary({ id: 1 })], 9)).toBe(false);
  });

  it("continues only the last failed turn with output and no pending Continue", () => {
    const failed = summary({ id: 7 });
    expect(continuableTurn([], [failed])).toEqual({ turn: failed, notice: null });
    expect(continuableTurn([], [failed, summary({ id: 8, outcome: "ok", failureReason: null })])).toBeNull();
    expect(continuableTurn([], [summary({ id: 7, firstOutputId: null })])).toBeNull();
    expect(continuableTurn([], [summary({ id: 7, failureReason: null })])).toBeNull();
    const continued = (status: Message["status"]) => makeSystemMessage({ id: 10, status, event: { event: "turn.continued", sessionId: 1, turnId: 7 } });
    expect(continuableTurn([continued("queued")], [failed])).toBeNull();
    const notice = continued("failed");
    expect(continuableTurn([notice], [failed])).toEqual({ turn: failed, notice });
  });

  it("anchors on the last output turn whatever zero-output turns failed after it", () => {
    const output = summary({ id: 7 });
    const notice = makeSystemMessage({ id: 10, status: "failed", event: { event: "turn.continued", sessionId: 1, turnId: 7 } });
    const zeroOutput = (id: number, inputs: TurnSummary["inputs"]) => summary({ id, firstOutputId: null, lastOutputId: null, inputs });
    const taken = [{ messageId: 10, role: "opening" as const, afterMessageId: 3 }];
    expect(continuableTurn([notice], [output, zeroOutput(8, taken)])).toEqual({ turn: output, notice });
    expect(continuableTurn([notice], [output, zeroOutput(8, taken), zeroOutput(9, taken)])).toEqual({ turn: output, notice });
    expect(continuableTurn([notice], [output, zeroOutput(8, [])])).toEqual({ turn: output, notice });
    expect(continuableTurn([{ ...notice, status: "queued" }], [output, zeroOutput(8, taken)])).toBeNull();
    expect(continuableTurn([notice], [output, zeroOutput(8, taken), summary({ id: 9, outcome: "ok", failureReason: null, firstOutputId: null })])).toBeNull();
    const rerun = summary({ id: 8, firstOutputId: 11, lastOutputId: 11, inputs: taken });
    expect(continuableTurn([notice], [output, rerun])).toEqual({ turn: rerun, notice: null });
  });

  it("does not resurrect T1 when a new user turn fails with zero output without a Continue notice", () => {
    const t1 = summary({ id: 7 });
    const t2 = summary({ id: 8, firstOutputId: null, lastOutputId: null, inputs: [{ messageId: 4, role: "opening", afterMessageId: 3 }] });
    const msgs = [makeUserMessage({ id: 1, status: "replied" }), makeToolMessage({ id: 2, text: "Bash: ls" }), makeMessage({ id: 3, text: "Half done" }), makeUserMessage({ id: 4, status: "failed", failureReason: QUOTA })];
    expect(continuableTurn(msgs, [t1, t2])).toBeNull();
    view(msgs, { turns: [t1, t2], resume: resumeOf() });
    expect(screen.queryByRole("button", { name: "Failed. Continue" })).toBeNull();
  });

  it("does not resurrect T1 after a failed Continue once a newer user message opens a zero-output failed turn", () => {
    const t1 = summary({ id: 7 });
    const notice = makeSystemMessage({ id: 4, status: "failed", failureReason: QUOTA, event: { event: "turn.continued", sessionId: 1, turnId: 7 } });
    const t2 = summary({ id: 8, firstOutputId: null, lastOutputId: null, inputs: [{ messageId: 4, role: "opening", afterMessageId: 3 }] });
    const newerUser = makeUserMessage({ id: 5, status: "failed", failureReason: QUOTA });
    const t3 = summary({ id: 9, firstOutputId: null, lastOutputId: null, inputs: [{ messageId: 5, role: "opening", afterMessageId: 4 }] });
    const msgs = [makeUserMessage({ id: 1, status: "replied" }), makeToolMessage({ id: 2, text: "Bash: ls" }), makeMessage({ id: 3, text: "Half done" }), notice, newerUser];
    expect(continuableTurn(msgs, [t1, t2, t3])).toBeNull();
    view(msgs, { turns: [t1, t2, t3], resume: resumeOf() });
    expect(screen.queryByRole("button", { name: "Failed. Continue" })).toBeNull();
  });

  it("does not resurrect T1 when an intermediate turn was stopped before a later zero-output failure", () => {
    const t1 = summary({ id: 7 });
    const notice = makeSystemMessage({ id: 4, status: "failed", failureReason: QUOTA, event: { event: "turn.continued", sessionId: 1, turnId: 7 } });
    const t2 = summary({ id: 8, firstOutputId: null, lastOutputId: null, inputs: [{ messageId: 4, role: "opening", afterMessageId: 3 }] });
    const stopped = summary({ id: 9, outcome: "interrupted", stopSource: "user", failureReason: null, firstOutputId: null, lastOutputId: null, inputs: [] });
    const t4 = summary({ id: 10, firstOutputId: null, lastOutputId: null, inputs: [] });
    const msgs = [makeUserMessage({ id: 1, status: "replied" }), makeToolMessage({ id: 2, text: "Bash: ls" }), makeMessage({ id: 3, text: "Half done" }), notice];
    expect(continuableTurn(msgs, [t1, t2, stopped, t4])).toBeNull();
    view(msgs, { turns: [t1, t2, stopped, t4], resume: resumeOf() });
    expect(screen.queryByRole("button", { name: "Failed. Continue" })).toBeNull();
  });
});

describe("Retry menu on a failed PM message", () => {
  it("opens a menu with the Fallback first and retries on the picked provider", async () => {
    const onRetryMessage = vi.fn();
    view([makeUserMessage({ id: 1, status: "failed", failureReason: QUOTA })], { resume: resumeOf(), onRetryMessage });
    await userEvent.click(screen.getByRole("button", { name: "Not sent. Click to resend" }));
    const menu = await screen.findByRole("menu", { name: "Retry" });
    const items = within(menu).getAllByRole("menuitem").map((item) => item.textContent);
    expect(items.slice(0, 2)).toEqual(["Retry", "Retry with Codex"]);
    expect(items).not.toContain("Retry with Claude Code");
    await userEvent.click(within(menu).getByRole("menuitem", { name: "Retry with Codex" }));
    expect(onRetryMessage).toHaveBeenCalledWith(1, "codex");
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("the delivered Failed. Retry key opens the same menu, and plain Retry keeps the provider", async () => {
    const onRetryMessage = vi.fn();
    view([makeUserMessage({ id: 1, status: "failed", meta: { deliveryConfirmed: true }, failureReason: QUOTA })], { resume: resumeOf(), onRetryMessage });
    await userEvent.click(screen.getByRole("button", { name: "Failed. Retry" }));
    await userEvent.click(within(await screen.findByRole("menu")).getByRole("menuitem", { name: "Retry" }));
    expect(onRetryMessage).toHaveBeenCalledWith(1, undefined);
  });

  it.each([
    ["a non-provider failure", { failureReason: "error: http2: server sent GOAWAY" }, resumeOf()],
    ["a chat outside a live PM", { failureReason: QUOTA }, undefined],
    ["a message whose turn already produced output", { failureReason: QUOTA }, resumeOf({ spent: () => true })],
  ])("retries in place on click for %s", async (_name, over, resume) => {
    const onRetryMessage = vi.fn();
    view([makeUserMessage({ id: 1, status: "failed", ...over })], { onRetryMessage, ...(resume !== undefined && { resume }) });
    await userEvent.click(screen.getByRole("button", { name: "Not sent. Click to resend" }));
    expect(screen.queryByRole("menu")).toBeNull();
    expect(onRetryMessage).toHaveBeenCalledWith(1, undefined);
  });
});

describe("Failed. Continue on a half-finished PM turn", () => {
  const messages = () => [makeUserMessage({ id: 1, status: "replied" }), makeToolMessage({ id: 2, text: "Bash: ls" }), makeMessage({ id: 3, text: "Half done" })];

  it("sits in the turn's progress column and continues on the picked provider", async () => {
    const resume = resumeOf();
    const { container } = view(messages(), { turns: [summary({ id: 7 })], resume });
    const key = screen.getByRole("button", { name: "Failed. Continue" });
    expect(container.querySelector("[data-turn]")).toContainElement(key);
    expect(key.title).toContain(QUOTA);
    await userEvent.click(key);
    const menu = await screen.findByRole("menu", { name: "Continue" });
    expect(within(menu).getAllByRole("menuitem")[1]).toHaveTextContent("Continue with Codex");
    await userEvent.click(within(menu).getByRole("menuitem", { name: "Continue with Codex" }));
    expect(resume.continueTurn).toHaveBeenCalledWith(7, "codex");
  });

  it("continues in place when the failure is not about the provider, and reports a rejected Continue", async () => {
    const resume = resumeOf({ continueTurn: vi.fn(() => Promise.reject(new Error("409"))) });
    view(messages(), { turns: [summary({ id: 7, failureReason: "error: http2: server sent GOAWAY" })], resume });
    await userEvent.click(screen.getByRole("button", { name: "Failed. Continue" }));
    expect(screen.queryByRole("menu")).toBeNull();
    expect(resume.continueTurn).toHaveBeenCalledWith(7, undefined);
    expect(await screen.findByRole("button", { name: "Continue failed. Try again" })).toBeEnabled();
  });

  describe("when the Continue fails again before output", () => {
    const AUTH = "API Error: 401 authentication_error: invalid x-api-key";
    const continued = makeSystemMessage({ id: 4, sessionId: 2, status: "failed", failureReason: AUTH, event: { event: "turn.continued", sessionId: 1, turnId: 7 } });
    const retried = (id: number, inputs: TurnSummary["inputs"] = [{ messageId: 4, role: "opening", afterMessageId: 3 }]) =>
      summary({ id, sessionId: 2, failureReason: AUTH, firstOutputId: null, lastOutputId: null, inputs });

    it.each([
      ["once", [retried(8)]],
      ["twice in a row", [retried(8), retried(9)]],
      ["before the vendor took it", [retried(8, [])]],
      ["before it was delivered", []],
    ])("keeps Failed. Continue on the output turn with the notice's reason and provider when it failed %s", async (_name, retries) => {
      const resume = resumeOf();
      const vendorOf = vi.fn(() => "claude" as const);
      const { container } = view([...messages(), continued], { turns: [summary({ id: 7, failureReason: "ECONNRESET" }), ...retries], resume, vendorOf });
      const keys = container.querySelectorAll("[data-continue-turn]");
      expect(keys).toHaveLength(1);
      expect(container.querySelector("[data-turn]")).toContainElement(keys[0] as HTMLElement);
      expect(keys[0]).toHaveAttribute("data-continue-turn", "7");
      expect((keys[0] as HTMLElement).title).toContain(AUTH);
      expect(vendorOf).toHaveBeenCalledWith(1, 2);
      await userEvent.click(keys[0] as HTMLElement);
      await userEvent.click(within(await screen.findByRole("menu", { name: "Continue" })).getByRole("menuitem", { name: "Continue with Codex" }));
      expect(resume.continueTurn).toHaveBeenCalledWith(7, "codex");
    });

    it("shows the failed continuation as an error, not as a finished Continued row", () => {
      view([...messages(), continued], { turns: [summary({ id: 7 }), retried(8)], resume: resumeOf() });
      expect(screen.queryByText("Continued")).toBeNull();
      expect(screen.getByText("Continue failed")).toBeInTheDocument();
    });
  });

  it("shows Continuing… while the request is in flight and lets the same anchor continue again once it settles", async () => {
    let settle = () => {};
    const resume = resumeOf({ continueTurn: vi.fn(() => new Promise<void>((resolve) => { settle = resolve; })) });
    view(messages(), { turns: [summary({ id: 7 })], resume });
    await userEvent.click(screen.getByRole("button", { name: "Failed. Continue" }));
    await userEvent.click(within(await screen.findByRole("menu")).getByRole("menuitem", { name: "Continue" }));
    expect(screen.getByRole("button", { name: "Continuing…" })).toBeDisabled();
    await act(async () => settle());
    expect(screen.getByRole("button", { name: "Failed. Continue" })).toBeEnabled();
  });

  it("does not show outside a live PM chat or once a newer turn exists", () => {
    view(messages(), { turns: [summary({ id: 7 })] });
    expect(screen.queryByRole("button", { name: "Failed. Continue" })).toBeNull();
  });
});
