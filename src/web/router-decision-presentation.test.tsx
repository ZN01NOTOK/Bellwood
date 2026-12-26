import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultLookOf } from "../shared/slimes.ts";
import { RouterDecisionCard, RouterDecisionPreview } from "./components/RouterDecisionCard.tsx";
import { routerDecisionText } from "./router-decision-text.ts";
import type { FleetDecisionEntry } from "./selectors.ts";
import { makeWaitingCard } from "./test-utils.ts";
import * as dataView from "./data-view.ts";
import { SETTLE_MS } from "./limits.ts";
import { WaitingAnswer } from "./next/chat/router/WaitingCards.tsx";
import { pointerClick } from "./test-pointer.ts";

const entry: FleetDecisionEntry = {
  card: makeWaitingCard(), deviceId: "local", deviceKey: "local", deviceName: "Local", self: true, online: true, look: defaultLookOf(1),
  decision: {
    key: "gate:local:5:export", deviceId: "local", pmId: 1, pmName: "Lee", projectId: 2, projectName: "Reports",
    conversationId: 3, question: "Export daily? The hourly report is incomplete.", context: "See the audit.",
    options: ["Daily", "Hourly"], askMessageId: null, createdAt: 1, updatedAt: 1,
    deliverables: [{ id: "report", label: "Audit file", name: "audit.md", href: "audit.md", mime: "text/markdown", size: 10, origin: null }],
    source: {
      kind: "gate", graphId: 5, graphTitle: "Reporting", nodeKey: "export", nodeTitle: "Regional export",
      blockedNodeCount: 1, nextNodeTitles: [], recommended: null, checkpoint: false,
    },
  },
};

it("keeps the full phone question, context and files ahead of A/B", () => {
  const onSubmit = vi.fn();
  const props = { entry, multiDevice: false, busy: false, error: null, onNoteFocus: vi.fn(), onNoteChange: vi.fn(), onSubmit, onOpenConversation: vi.fn() };
  render(<RouterDecisionCard {...props} />);
  const card = within(screen.getByRole("article", { name: entry.decision.question }));
  expect(card.queryByText("Regional export")).toBeNull();
  expect(card.queryByText("Reports")).toBeNull();
  expect(card.getByRole("button", { name: "Lee" })).toBeVisible();
  expect(card.getByText("Lee")).toHaveAttribute("title", "Lee");
  const heading = card.getByRole("heading", { name: entry.decision.question });
  expect(heading).toHaveClass("type-panel-title");
  const body = heading.nextElementSibling!;
  expect(body).toHaveAttribute("data-card-body");
  expect(body).toHaveTextContent("See the audit.");
  expect(card.getByRole("button", { name: "Audit file" }).closest("[data-card-body]")).toBe(body);
  const choices = card.getByRole("group", { name: "Options" });
  expect(body.nextElementSibling).toBe(choices);
  fireEvent.click(within(choices).getByRole("button", { name: /Hourly/ }));
  expect(onSubmit).toHaveBeenCalledWith(entry, 1, "");
});

it("selects the original gate key from identical phone previews by keyboard and pointer", () => {
  const onSelect = vi.fn();
  const gate = entry.decision.source;
  if (gate.kind !== "gate") throw Error("Expected gate fixture");
  const other = { ...entry, decision: { ...entry.decision, key: "gate:local:5:archive", source: { ...gate, nodeKey: "archive", nodeTitle: "Regional archive" } } };
  render(<>{[entry, other].map((item) => <RouterDecisionPreview key={item.decision.key} entry={item} multiDevice={false} onSelect={onSelect} />)}</>);
  const previews = screen.getAllByRole("button", { name: /^Export daily\?/u });
  expect(previews).toHaveLength(2);
  fireEvent.click(previews[0]!, { detail: 0 });
  expect(onSelect).toHaveBeenLastCalledWith(entry.decision.key, true);
  fireEvent.click(previews[1]!, { detail: 1 });
  expect(onSelect).toHaveBeenLastCalledWith(other.decision.key, false);
  expect(screen.queryByText("Regional export")).toBeNull();
  expect(screen.getAllByText(entry.decision.question)[0]).toBeVisible();
});

it("keeps phone preview hints for the full question, project and computer", () => {
  const preview = (question: string) => (
    <RouterDecisionPreview entry={{ ...entry, decision: { ...entry.decision, question } }} multiDevice onSelect={vi.fn()} />
  );
  const view = render(preview("Proceed?\nOnly in Europe."));
  const line = screen.getByText("Proceed?").closest(".truncate")!;
  expect(line).toHaveAttribute("title", "Proceed?\nOnly in Europe.");
  view.rerender(preview("Proceed?"));
  for (const text of ["Proceed?", "Lee", "Local"]) expect(screen.getByText(text)).toHaveAttribute("title", text);
});

it("keeps the complete authored first line visible in collapsed router items from the same PM", () => {
  const questions = ["Proceed? Europe rollout.", "Proceed? Canada rollout."];
  const entries = questions.map((question, index) => ({
    ...entry, decision: { ...entry.decision, key: `router-item:${index}`, question, source: { kind: "router_item" as const, itemId: index } },
  }));
  render(<>{entries.map((item) => <RouterDecisionPreview key={item.decision.key} entry={item} multiDevice={false} onSelect={vi.fn()} />)}</>);
  for (const question of questions) expect(screen.getByText(question, { exact: true })).toBeVisible();
});

describe("authored decision text", () => {
  it("preserves the exact substrings and spacing in a single-line question with a plain explanation", () => {
    expect(routerDecisionText("改为每天？依据见曲线。", "单独备注。")).toEqual({
      title: "改为每天？", detail: "依据见曲线。", emphasized: true,
    });
    expect(routerDecisionText("Publish?  Logs attached.", "See the audit.")).toEqual({ title: "Publish?", detail: "  Logs attached.", emphasized: true });
  });
  it.each(["Go now? Or wait?", "Open /reports?region=west.", "Visit https://example.test/search? Then wait.", "The operator ? is special.", "Keep the `?` marker.", "Two steps without a question", "Did Lee say “hold?” yesterday?"])(
    "preserves an ambiguous or unstructured title verbatim: %s", (title) => {
      expect(routerDecisionText(title, "Context")).toEqual({ title, detail: "", emphasized: false });
    },
  );
});

it.each([
  ["Staging passed.\n\nShould production be deployed?", ""],
  ["Deploy now?\n\nOr wait for approval?", ""],
  ["Staging passed.", "Should production be deployed?"],
  ["Deploy now?", "Staging passed.\n\nOr wait for approval?"],
  ["Deploy now?\n\nOr wait until tomorrow.", "Logs attached."],
  ["现在发布？", "还是明天再发。"],
  ["Proceed? [scope]: /exports/europe", ""],
  ["Deploy now?\n\n- Or wait until tomorrow.", ""],
  ["Deploy now?\n\n> Only when approved", ""],
  ["Proceed? <span>Only after approval</span>", ""],
])("keeps the complete authored prompt ahead of options when the lead is not a sole question", (question, context) => {
  expect(routerDecisionText(question, context)).toEqual({ title: question, detail: "", emphasized: false });
  const decision = { ...entry.decision, question, context, deliverables: [] };
  render(<RouterDecisionCard entry={{ ...entry, decision }} multiDevice={false} busy={false} error={null}
    onNoteFocus={vi.fn()} onNoteChange={vi.fn()} onSubmit={vi.fn()} onOpenConversation={vi.fn()} />);
  const card = screen.getByRole("article");
  const heading = within(card).getByRole("heading");
  const options = within(card).getByRole("group", { name: "Options" });
  expect(heading.textContent).toBe(question);
  expect(heading).toHaveClass("type-panel-title");
  expect(heading.compareDocumentPosition(options) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  for (const paragraph of context.split(/\n\s*\n/u).filter(Boolean)) {
    const line = within(card).getByText(paragraph, { exact: true });
    expect(line.compareDocumentPosition(options) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  }
});

describe("desktop Router questions", () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it("keeps the authored prompt and file before the answers and guards both answering and paging", async () => {
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const { decision } = entry;
    const shown = makeWaitingCard({ ...decision, decision });
    const next = makeWaitingCard({ key: "gate:local:5:archive", question: shown.question });
    const submit = vi.fn(() => true);
    const onTurn = vi.fn();
    const answer = vi.spyOn(dataView, "useCardAnswer").mockReturnValue({
      phase: "idle", reply: null, error: null, unsure: false, needsUpload: false, writable: true,
      detail: { status: "ready", card: shown, error: null, retry: vi.fn() }, submit, retry: vi.fn(), dismiss: vi.fn(),
    });
    render(<WaitingAnswer
      project={{ key: "project", device: shown.device, shown, cards: [shown, next], sent: null, end: null }}
      name={decision.pmName} computer={entry.deviceName} onTurn={onTurn} onReply={vi.fn()}
      hold={{ isFree: true, isStill: false, byMouse: false, at: null }}
    />);
    expect(answer).toHaveBeenCalledWith(decision.key);
    const card = within(screen.getByRole("group", { name: "Question" }));
    const hourly = card.getByRole("button", { name: /Hourly/ });
    const more = card.getByRole("button", { name: "Next question" });
    for (const part of [card.getByText(decision.question), card.getByText("See the audit."), card.getByText("audit.md")]) {
      expect(part).toBeVisible();
      expect(part.compareDocumentPosition(hourly) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
    await pointerClick(hourly);
    await pointerClick(more);
    expect(submit).not.toHaveBeenCalled();
    expect(onTurn).not.toHaveBeenCalled();
    now += SETTLE_MS;
    await pointerClick(hourly);
    expect(submit).toHaveBeenCalledExactlyOnceWith({ optionIndex: 1, note: "" });
    await pointerClick(more);
    expect(onTurn).toHaveBeenCalledExactlyOnceWith(next.key);
  });
});
