import { render, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { useResolvedTheme } from "../ui-theme.ts";
import { BusyIcon, StateMark, useStatusWordShown, WORK_STATUS_GLYPHS } from "../ui/status-glyphs.tsx";
import { WORK_STATUS_META, type WorkStatus } from "../work-status.ts";
import { WorkStatusIcon } from "./WorkStatusIcon.tsx";

const STATUSES = Object.keys(WORK_STATUS_META) as WorkStatus[];
const GLYPHED = STATUSES.filter((status) => WORK_STATUS_GLYPHS[status].shape !== null);
const INK: Partial<Record<WorkStatus, string>> = {
  done: "var(--graph-done-ink)",
  running: "var(--graph-done-ink)",
  waiting: "var(--attention)",
  waiting_pm: "var(--graph-pm-ink)",
  pending: "var(--muted-foreground)",
  skipped: "var(--muted-foreground)",
  failed: "var(--graph-failed-ink)",
  cancelled: "var(--graph-failed-ink)",
};


describe("WorkStatusIcon", () => {
  afterEach(() => {
    useResolvedTheme.setState("light");
  });

  it.each(["light", "dark"] as const)("draws every status as one thin outline glyph with no fill in %s theme", (theme) => {
    useResolvedTheme.setState(theme);
    for (const status of GLYPHED) {
      const { container, unmount } = render(<WorkStatusIcon status={status} workerId={23} statusSource="card" />);
      const svg = container.firstElementChild!;
      expect(svg.tagName.toLowerCase(), status).toBe("svg");
      expect(svg).toHaveAttribute("data-work-status", status);
      expect(svg).toHaveAttribute("data-worker-id", "23");
      expect(svg).toHaveAttribute("data-worker-status-source", "card");
      expect(svg).toHaveAttribute("viewBox", "0 0 16 16");
      expect(svg).toHaveAttribute("fill", "none");
      expect(svg).toHaveAttribute("stroke", INK[status]!);
      expect(svg).toHaveAttribute("stroke-width", "1.25");
      expect(svg.querySelectorAll("[fill]:not([fill='none'])"), status).toHaveLength(0);
      for (const circle of svg.querySelectorAll("circle")) expect(circle, status).toHaveAttribute("r", "6.5");
      unmount();
    }
  });

  it("renders nothing for flagged, leaving the status word to its surface", () => {
    const { container } = render(<WorkStatusIcon status="flagged" workerId={23} statusSource="card" />);
    expect(container.innerHTML).toBe("");
  });

  it("spins the running arc over a light track and dashes the pending ring", () => {
    const running = render(<WorkStatusIcon status="running" />).container.firstElementChild!;
    expect(running).toHaveClass("loading-ring");
    expect(running).not.toHaveClass("motion-safe:animate-spin");
    expect(running.querySelector("circle")).toHaveAttribute("stroke", "var(--border-strong)");
    expect(running.querySelector(":scope > path")).toHaveAttribute("d", "M8 1.5A6.5 6.5 0 0 1 14.5 8");

    const pending = render(<WorkStatusIcon status="pending" />).container.firstElementChild!;
    expect(pending).not.toHaveClass("loading-ring");
    expect(pending.querySelector("circle")).toHaveAttribute("stroke-dasharray", "2.3 2.4");
  });

  it("keeps phone status words beside ambiguous or missing marks", () => {
    const { result } = renderHook(useStatusWordShown);
    expect(STATUSES.filter(result.current).sort()).toEqual(["cancelled", "failed", "flagged", "waiting", "waiting_pm"]);
    expect(result.current(null)).toBe(false);
  });

  it.each([
    ["working", "Working"], ["waiting", "Waiting"], ["needsYou", "Needs you"],
    ["done", "Done"], ["notDone", "Not done"], ["error", "Error"],
    ["cancelled", "Cancelled"], ["skipped", "Skipped"],
    ["ended", "Ended, result unavailable"],
  ] as const)("gives the desktop %s mark its accessible name and moves only working dots", (state, label) => {
    const { getByRole } = render(<StateMark state={state} />);
    const mark = getByRole("img", { name: label });
    expect(mark).toHaveAttribute("data-mark", state);
    expect(mark.querySelectorAll(".t-mark-dot")).toHaveLength(state === "working" ? 3 : 0);
    if (state === "waiting" || state === "needsYou") expect(mark.querySelectorAll("circle")).toHaveLength(3);
  });

  it("gives all desktop work that is over the same disc and line, and only changes the symbol", () => {
    const draw = (state: "done" | "cancelled" | "skipped") => {
      const mark = render(<StateMark state={state} />).container.querySelector("svg")!;
      const symbol = mark.querySelector("path")!;
      const d = symbol.getAttribute("d");
      symbol.removeAttribute("d");
      return { d, rest: mark.innerHTML };
    };
    const done = draw("done");
    const cancelled = draw("cancelled");
    expect(done.d).toBe("m5 8.3 2.1 2.1L11.1 6");
    expect(done.rest).toContain('r="7"');
    expect(cancelled.rest).toBe(done.rest);
    expect(cancelled.d).not.toBe(done.d);
    expect(draw("skipped")).toEqual(cancelled);
  });

  it("uses the running glyph as the busy spinner at the default 16px size", () => {
    const busy = render(<BusyIcon />).container.querySelector("svg")!;
    expect(busy).toHaveClass("loading-ring", "size-4");
    expect(busy.querySelector(":scope > path")).not.toBeNull();
    expect(busy).toHaveAttribute("stroke", INK.running);
    expect(busy).toHaveAttribute("aria-hidden", "true");
  });
});
