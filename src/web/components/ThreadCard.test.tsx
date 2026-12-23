import { render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { formatTime } from "../format.ts";
import { ThreadCard } from "./ThreadCard.tsx";

const ts = Date.UTC(2026, 10, 23, 4, 15, 0);

describe("ThreadCard", () => {
  it("only labels a verified review with its verdict and commit, without marking the Worker complete", () => {
    const line = { workerId: 1, workerConversationId: 2, title: "Audit", readonly: true, event: "report", status: "done",
      summary: "Report", reportedVerdict: "PASS" } as const;
    const fact = { sha: "a".repeat(40), checkedAt: ts, reason: null };
    const card = (verification: "verified" | "pending" | "invalid" | "unavailable" | "superseded") =>
      <ThreadCard line={{ ...line, reviewFact: { ...fact, verification } }} open={false} onOpen={vi.fn()} />;
    const { container, rerender } = render(card("verified"));
    expect(screen.getByText("PASS at aaaaaaaaaaaa")).toBeVisible();
    for (const state of ["pending", "invalid", "unavailable", "superseded"] as const) {
      rerender(card(state));
      expect(screen.queryByText(/PASS/)).toBeNull();
      expect(container.querySelector('[data-tone="success"]')).toBeNull();
    }
  });
  it("names an unconfirmed report with the visible label, cleaned title and first summary line", () => {
    const { container } = render(
      <ThreadCard
        line={{ workerId: 3, workerConversationId: 30, title: "修复: Fix login bug", readonly: false, event: "report", status: "done", summary: "Patched token refresh\nSecond line" }}
        open={false}
        createdAt={ts}
        onOpen={vi.fn()}
      />,
    );
    const button = screen.getByRole("button");
    expect(screen.getByText("Reported")).toBeVisible();
    expect(button).toHaveAccessibleName("Fix login bug, Reported, Patched token refresh");
    expect(button).toHaveTextContent(`Fix login bugReported${formatTime(ts)}`, { normalizeWhitespace: true });
    expect(button).not.toHaveTextContent("修复:");
    expect(button).not.toHaveTextContent("Done");
    expect(button).not.toHaveTextContent("Patched token refresh");
    expect(container.querySelector("[data-slot='avatar']")).toBeNull();
  });

  it("uses the compact title and Work metadata scales and keeps a hairline when joined", () => {
    const line = { workerId: 3, workerConversationId: 30, title: "Build", readonly: false, event: "report", status: "done", summary: "ok" } as const;
    const { container, rerender } = render(<ThreadCard line={line} open={false} onOpen={vi.fn()} />);
    const article = container.querySelector("article[data-worker-report]");
    expect(article).toHaveClass("mt-4");
    expect(article).not.toHaveClass("border-t");
    expect(screen.getByRole("button")).toHaveClass("h-6.5");
    expect(screen.getByText("Build")).toHaveClass("type-meta", "text-foreground");
    expect(container.querySelector("[data-slot='avatar']")).toBeNull();
    expect(screen.getByText("Reported")).toHaveClass("type-work-meta", "shrink-0");
    expect(container.querySelector("[data-dot]")).toBeNull();

    rerender(<ThreadCard line={line} open={false} joined onOpen={vi.fn()} />);
    expect(article).toHaveClass("border-t", "border-border");
    expect(article).not.toHaveClass("mt-4");
    expect(article).toHaveAttribute("data-joined");

    rerender(<ThreadCard line={{ ...line, completedStep: true }} open={false} onOpen={vi.fn()} />);
    expect(screen.getByRole("button")).toHaveAccessibleName("Build, Done, ok");
    expect(container.querySelector('svg[data-status="done"]')).toHaveAttribute("stroke", "var(--graph-done-ink)");
    expect(screen.queryByText("Reported")).toBeNull();
    rerender(<ThreadCard line={{ ...line, completedStep: true, reportedVerdict: "FAIL" }} open={false} onOpen={vi.fn()} />);
    expect(container.querySelector(".work-status-icon")).toBeNull();
    expect(screen.getByText("Reported review failure")).toBeVisible();
  });

  it("truncates a long title on one line and keeps the full title in title", () => {
    const title = "A very long Piece title that does not fit beside the time in a narrow conversation";
    render(
      <ThreadCard
        line={{ workerId: 3, workerConversationId: 30, title, readonly: false, event: "report", status: "done", summary: "ok" }}
        open={false}
        onOpen={vi.fn()}
      />,
    );
    const label = screen.getByText(title);
    expect(label).toHaveClass("truncate");
    expect(label).toHaveAttribute("title", title);
  });

  it("names the described failure and shows the error label for turn_failed and worktree_failed", () => {
    const raw = "error_during_execution: API Error: 529 Overloaded";
    const { container, rerender } = render(
      <ThreadCard
        line={{ workerId: 3, workerConversationId: 30, title: "Build", readonly: false, event: "turn_failed", status: null, summary: raw }}
        open={false}
        onOpen={vi.fn()}
      />,
    );
    expect(screen.getByRole("button", { name: "Build, Error, 服务繁忙，稍后重试" })).toHaveTextContent("Error");
    expect(container.querySelector("[data-dot]")).toBeNull();

    rerender(
      <ThreadCard
        line={{ workerId: 3, workerConversationId: 30, title: "Build", readonly: false, event: "worktree_failed", status: null, summary: "branch conflict" }}
        open={false}
        onOpen={vi.fn()}
      />,
    );
    expect(screen.getByRole("button", { name: "Build, Error, branch conflict" })).not.toHaveTextContent("branch conflict");
    expect(screen.getByText("Error")).toBeVisible();
    expect(container.querySelector("[data-dot]")).toBeNull();
  });

  it("keeps phone status dots and compact typography", () => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("coarse") }));
    onTestFinished(() => { vi.unstubAllGlobals(); });
    const { container, rerender } = render(
      <ThreadCard
        line={{ workerId: 3, workerConversationId: 30, title: "Step", readonly: false, event: "report", status: "done", summary: "ok" }}
        open={false}
        onOpen={vi.fn()}
      />,
    );
    expect(container.querySelector("[data-dot]")).toHaveClass("bg-success", "rounded-full", "size-2", "shrink-0");
    expect(screen.getByRole("button")).toHaveAccessibleName("Step, Done, ok");
    expect(screen.getByRole("button")).toHaveClass("text-minor");
    expect(container.querySelector("svg")).toHaveClass("size-3");

    rerender(
      <ThreadCard
        line={{ workerId: 3, workerConversationId: 30, title: "Step", readonly: false, event: "report", status: "problem", summary: "blocked" }}
        open={false}
        onOpen={vi.fn()}
      />,
    );
    expect(container.querySelector("[data-dot]")).toHaveClass("bg-flagged");
    expect(container.querySelector("[data-dot]")).not.toHaveClass("bg-danger");
    expect(screen.getByRole("button")).toHaveAttribute("aria-label", "Step, Flagged, blocked");

    rerender(
      <ThreadCard
        line={{ workerId: 3, workerConversationId: 30, title: "Step", readonly: false, event: "report", status: "gave_up", summary: "stopped" }}
        open={false}
        onOpen={vi.fn()}
      />,
    );
    expect(container.querySelector("[data-dot]")).toHaveClass("bg-danger");

    rerender(
      <ThreadCard
        line={{ workerId: 3, workerConversationId: 30, title: "Step", readonly: false, event: "report", status: "unformatted", summary: "plain" }}
        open={false}
        onOpen={vi.fn()}
      />,
    );
    expect(container.querySelector("[data-dot]")).toBeNull();
  });

  it("opens the Worker on click and on Enter or Space", async () => {
    const user = userEvent.setup();
    const onOpen = vi.fn();
    render(
      <ThreadCard
        line={{ workerId: 3, workerConversationId: 42, title: "Task", readonly: false, event: "report", status: "done", summary: "ok" }}
        open={false}
        onOpen={onOpen}
      />,
    );
    const btn = screen.getByRole("button");
    await user.click(btn);
    btn.focus();
    await user.keyboard("{Enter}");
    await user.keyboard(" ");
    expect(onOpen).toHaveBeenCalledTimes(3);
    expect(onOpen).toHaveBeenNthCalledWith(1, 42);
    expect(onOpen).toHaveBeenNthCalledWith(2, 42);
    expect(onOpen).toHaveBeenNthCalledWith(3, 42);
  });

  it("has no resting outline and takes the open fill while its Worker is open in the side panel", () => {
    const { rerender } = render(
      <ThreadCard
        line={{ workerId: 3, workerConversationId: 42, title: "Task", readonly: false, event: "report", status: "done", summary: "ok" }}
        open={false}
        onOpen={vi.fn()}
      />,
    );
    const closedBtn = screen.getByRole("button");
    expect(closedBtn).toHaveClass("rounded-pill", "hover:bg-hover");
    expect(closedBtn).not.toHaveClass("border", "bg-open");
    expect(closedBtn.querySelector(".type-work-meta")).toHaveClass("shrink-0");

    rerender(
      <ThreadCard
        line={{ workerId: 3, workerConversationId: 42, title: "Task", readonly: false, event: "report", status: "done", summary: "ok" }}
        open={true}
        onOpen={vi.fn()}
      />,
    );
    const openBtn = screen.getByRole("button");
    expect(openBtn).toHaveClass("bg-open");
    expect(openBtn.querySelector(".type-work-meta")).toHaveClass("shrink-0");
    expect(openBtn).not.toHaveClass("border");
    expect(openBtn.closest("[data-open]")).not.toBeNull();
  });
});
