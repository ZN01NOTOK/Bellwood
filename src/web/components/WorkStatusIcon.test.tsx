import { render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useResolvedTheme } from "../ui-theme.ts";
import { BusyIcon, WORK_STATUS_GLYPHS } from "../ui/status-glyphs.tsx";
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

const stubPhone = () => vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("coarse") }));

describe("WorkStatusIcon", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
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

  it("draws no mark for flagged and keeps its status on the word", () => {
    const { container } = render(<WorkStatusIcon status="flagged" workerId={23} statusSource="card" />);
    expect(container.querySelector("svg")).toBeNull();
    const span = container.firstElementChild!;
    expect(span).toHaveAttribute("data-work-status", "flagged");
    expect(span).toHaveAttribute("data-status", "flagged");
    expect(span).toHaveAttribute("aria-hidden", "true");
  });

  it("spins the running arc over a light track and dashes the pending ring", () => {
    const running = render(<WorkStatusIcon status="running" />).container.firstElementChild!;
    expect(running).toHaveClass("loading-ring", "motion-safe:animate-spin");
    expect(running.querySelector("circle")).toHaveAttribute("stroke", "var(--border-strong)");
    expect(running.querySelector("path")).toHaveAttribute("d", "M8 1.5A6.5 6.5 0 0 1 14.5 8");

    const pending = render(<WorkStatusIcon status="pending" />).container.firstElementChild!;
    expect(pending).not.toHaveClass("motion-safe:animate-spin");
    expect(pending.querySelector("circle")).toHaveAttribute("stroke-dasharray", "2.3 2.4");
  });

  it("draws the same glyph on phone and desktop", () => {
    for (const status of STATUSES) {
      const desktop = render(<WorkStatusIcon status={status} />);
      const desktopMarkup = desktop.container.innerHTML;
      desktop.unmount();
      stubPhone();
      const phone = render(<WorkStatusIcon status={status} />);
      expect(phone.container.innerHTML, status).toBe(desktopMarkup);
      phone.unmount();
      vi.unstubAllGlobals();
    }
  });

  it("renders only the status word on desktop text-only rows", () => {
    const { container } = render(<WorkStatusIcon status="done" textOnly />);
    expect(container.querySelector("svg")).toBeNull();
    expect(container.firstElementChild).toHaveAttribute("data-work-status", "done");
  });

  it("uses the running glyph as the busy spinner at the default 16px size", () => {
    const busy = render(<BusyIcon />).container.querySelector("svg")!;
    expect(busy).toHaveClass("loading-ring", "motion-safe:animate-spin", "size-4");
    expect(busy).toHaveAttribute("stroke", INK.running);
    expect(busy).toHaveAttribute("aria-hidden", "true");
  });
});
