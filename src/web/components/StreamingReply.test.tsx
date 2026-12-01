import { act, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { defaultLookOf } from "../../shared/slimes.ts";
import { createLiveStreamStore } from "../stream-store.ts";
import { splitMarkdownBlocks } from "../streaming-markdown.ts";
import { Markdown } from "./Markdown.tsx";
import { TurnView } from "./Messages.tsx";
import { StreamingReply } from "./StreamingReply.tsx";

afterEach(() => vi.unstubAllGlobals());

function setupReply() {
  const store = createLiveStreamStore();
  const stream = { type: "session.stream", sessionId: 1, conversationId: 1 } as const;
  store.applyStreamEvent({ ...stream, mode: "reset", streamSeq: 1, delta: "Existing text" });
  return { source: { store, id: 1 }, stream };
}

it("shows the full received prefix on returning and paces only subsequent text", () => {
  const frame = vi.fn(() => 1);
  vi.stubGlobal("requestAnimationFrame", frame);
  const { source, stream } = setupReply();
  const view = render(<StreamingReply source={source} />);
  view.rerender(<StreamingReply source={{ ...source, id: 2 }} />);
  expect(screen.queryByText("Existing text")).toBeNull();
  view.rerender(<StreamingReply source={source} />);
  expect(screen.getByText("Existing text")).toBeVisible();
  expect(screen.getByText("Existing text").closest(".markdown")).not.toHaveClass("stream-tail");
  expect(frame).not.toHaveBeenCalled();
  act(() => source.store.applyStreamEvent({ ...stream, mode: "append", streamSeq: 2, delta: " more" }));
  expect(screen.getByText("Existing text")).toBeVisible();
  expect(frame).toHaveBeenCalledTimes(1);
});

it("places bottom turn progress after the incremental reply", () => {
  const { source } = setupReply();
  const { container } = render(<TurnView
    turn={{ work: [], checklists: [], parts: [], startedAt: 1, endedAt: 1, durationMs: null, turnId: 1 }}
    identity={{ name: "PM", look: defaultLookOf(1) }}
    status={<span>Working</span>}
    streamSource={source}
    actions={{ retry: {}, onOpenWorker: vi.fn(), onRetryMessage: vi.fn(), onRevertPersona: vi.fn() }}
  />);
  const article = container.querySelector("[data-streaming]")!;
  expect(article.compareDocumentPosition(screen.getByText("Working")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

it("keeps a loose list together while the next marker is arriving", () => {
  for (const marker of ["2", "2.", "2. ", "2. second"]) {
    expect(splitMarkdownBlocks("1. first\n\n" + marker).frozen).toEqual([]);
  }
});

it.each(["    ", "\t"])("parses an indented streaming line as code", (indent) => {
  const { container } = render(<Markdown text={indent + "example"} reveal />);
  expect(container.querySelector("pre code")).toHaveTextContent("example");
});
