import { render, screen, within } from "@testing-library/react";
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

function view(messages: Message[], { turns, resume, onRetryMessage = vi.fn() }: { turns?: TurnSummary[]; resume?: ResumeContext; onRetryMessage?: MessageActions["onRetryMessage"] } = {}) {
  const actions: MessageActions = {
    retry: {},
    onOpenWorker: () => {},
    onRetryMessage,
    onRevertPersona: () => Promise.resolve(),
    vendorOf: () => "claude",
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
    expect(continuableTurn([], [failed])).toBe(failed);
    expect(continuableTurn([], [failed, summary({ id: 8, outcome: "ok", failureReason: null })])).toBeNull();
    expect(continuableTurn([], [summary({ id: 7, firstOutputId: null })])).toBeNull();
    expect(continuableTurn([], [summary({ id: 7, failureReason: null })])).toBeNull();
    const continued = (status: Message["status"]) => makeSystemMessage({ id: 10, status, event: { event: "turn.continued", sessionId: 1, turnId: 7 } });
    expect(continuableTurn([continued("queued")], [failed])).toBeNull();
    expect(continuableTurn([continued("failed")], [failed])).toBe(failed);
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
    expect(await screen.findByRole("button", { name: "Continuing…" })).toBeDisabled();
  });

  it("continues in place when the failure is not about the provider, and reports a rejected Continue", async () => {
    const resume = resumeOf({ continueTurn: vi.fn(() => Promise.reject(new Error("409"))) });
    view(messages(), { turns: [summary({ id: 7, failureReason: "error: http2: server sent GOAWAY" })], resume });
    await userEvent.click(screen.getByRole("button", { name: "Failed. Continue" }));
    expect(screen.queryByRole("menu")).toBeNull();
    expect(resume.continueTurn).toHaveBeenCalledWith(7, undefined);
    expect(await screen.findByRole("button", { name: "Continue failed. Try again" })).toBeEnabled();
  });

  it("does not show outside a live PM chat or once a newer turn exists", () => {
    view(messages(), { turns: [summary({ id: 7 })] });
    expect(screen.queryByRole("button", { name: "Failed. Continue" })).toBeNull();
  });
});
