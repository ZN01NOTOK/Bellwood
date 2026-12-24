import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { defaultLookOf } from "../shared/slimes.ts";
import { RouterDecisionCard, RouterDecisionPreview } from "./components/RouterDecisionCard.tsx";
import { routerDecisionText } from "./router-decision-text.ts";
import type { FleetDecisionEntry } from "./selectors.ts";
import { makeWaitingCard } from "./test-utils.ts";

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

it("emphasizes only a plain opening question and keeps literal explanation, context and files ahead of A/B", () => {
  const onSubmit = vi.fn();
  const props = { entry, multiDevice: false, busy: false, error: null, onNoteFocus: vi.fn(), onNoteChange: vi.fn(), onSubmit, onOpenConversation: vi.fn() };
  const view = render(<RouterDecisionCard {...props} desktop />);
  const card = within(screen.getByRole("article", { name: entry.decision.question }));
  expect(card.queryByText("Regional export")).toBeNull();
  expect(card.queryByText("Reports")).toBeNull();
  expect(card.getByRole("button", { name: "Lee" })).toBeVisible();
  expect(card.getByText("Lee")).not.toHaveAttribute("title");
  const heading = card.getByRole("heading", { name: "Export daily?" });
  expect(heading).toHaveClass("type-panel-title");
  const literal = card.getByText("The hourly report is incomplete.");
  expect(literal).toHaveClass("type-prose");
  expect(heading.textContent! + literal.textContent!).toBe(entry.decision.question);
  const body = literal.nextElementSibling!;
  expect(body).toHaveAttribute("data-card-body");
  expect(body).toHaveTextContent("See the audit.");
  expect(card.getByRole("button", { name: "Audit file" }).closest("[data-card-body]")).toBe(body);
  const choices = card.getByRole("group", { name: "Options" });
  expect(body.nextElementSibling).toBe(choices);
  fireEvent.click(within(choices).getByRole("button", { name: /Hourly/ }));
  expect(onSubmit).toHaveBeenCalledWith(entry, 1, "");
  view.rerender(<RouterDecisionCard {...props} desktop={false} />);
  expect(card.getByText("Lee")).toHaveAttribute("title", "Lee");
  expect(screen.getByRole("heading", { name: entry.decision.question }).nextElementSibling).toHaveAttribute("data-card-body");
});

it("leads with the gate's authored object, preserves the question and selects the original key", () => {
  const onSelect = vi.fn();
  const gate = entry.decision.source;
  if (gate.kind !== "gate") throw Error("Expected gate fixture");
  const other = { ...entry, decision: { ...entry.decision, key: "gate:local:5:archive", source: { ...gate, nodeKey: "archive", nodeTitle: "Regional archive" } } };
  const view = render(<>{[entry, other].map((item) => <RouterDecisionPreview key={item.decision.key} desktop entry={item} multiDevice={false} onSelect={onSelect} />)}</>);
  fireEvent.click(screen.getByRole("button", { name: /^Regional export\s+Export daily\?/u }), { detail: 0 });
  expect(onSelect).toHaveBeenLastCalledWith(entry.decision.key, true);
  fireEvent.click(screen.getByRole("button", { name: /^Regional archive\s+Export daily\?/u }), { detail: 1 });
  expect(onSelect).toHaveBeenLastCalledWith(other.decision.key, false);
  view.rerender(<RouterDecisionPreview desktop={false} entry={entry} multiDevice={false} onSelect={onSelect} />);
  expect(screen.queryByText("Regional export")).toBeNull();
  expect(screen.getByText(entry.decision.question)).toBeVisible();
});

it("keeps preview hints for hidden lines and mobile but skips fully displayed desktop text", () => {
  const preview = (question: string, desktop = true) => (
    <RouterDecisionPreview desktop={desktop} entry={{ ...entry, decision: { ...entry.decision, question } }} multiDevice onSelect={vi.fn()} />
  );
  const view = render(preview("Proceed?\nOnly in Europe."));
  const line = screen.getByText("Proceed?").closest(".truncate")!;
  expect(line).toHaveAttribute("title", "Regional export\nProceed?\nOnly in Europe.");
  view.rerender(preview("Proceed?"));
  for (const label of [line, screen.getByText("Lee"), screen.getByText("Local")]) expect(label).not.toHaveAttribute("title");
  view.rerender(preview("Proceed?", false));
  for (const text of ["Proceed?", "Lee", "Local"]) expect(screen.getByText(text)).toHaveAttribute("title", text);
});

it("keeps the complete authored first line visible in collapsed router items from the same PM", () => {
  const questions = ["Proceed? Europe rollout.", "Proceed? Canada rollout."];
  const entries = questions.map((question, index) => ({
    ...entry, decision: { ...entry.decision, key: `router-item:${index}`, question, source: { kind: "router_item" as const, itemId: index } },
  }));
  render(<>{entries.map((item) => <RouterDecisionPreview key={item.decision.key} desktop entry={item} multiDevice={false} onSelect={vi.fn()} />)}</>);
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
  render(<RouterDecisionCard entry={{ ...entry, decision }} desktop multiDevice={false} busy={false} error={null}
    onNoteFocus={vi.fn()} onNoteChange={vi.fn()} onSubmit={vi.fn()} onOpenConversation={vi.fn()} />);
  const card = screen.getByRole("article");
  const heading = within(card).getByRole("heading");
  const options = within(card).getByRole("group", { name: "Options" });
  expect(heading.textContent).toBe(question);
  expect(heading).toHaveClass("whitespace-pre-wrap", "type-prose");
  expect(heading.compareDocumentPosition(options) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  for (const paragraph of context.split(/\n\s*\n/u).filter(Boolean)) {
    const line = within(card).getByText(paragraph, { exact: true });
    expect(line.compareDocumentPosition(options) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  }
});
