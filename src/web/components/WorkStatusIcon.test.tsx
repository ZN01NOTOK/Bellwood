import { render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useResolvedTheme } from "../ui-theme.ts";
import { WORK_STATUS_META, type WorkStatus } from "../work-status.ts";
import { WorkStatusIcon } from "./WorkStatusIcon.tsx";

describe("WorkStatusIcon", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    useResolvedTheme.setState("light");
  });

  it.each(["light", "dark"] as const)("uses only desktop rings, clocks and checks in every %s surface", theme => {
    useResolvedTheme.setState(theme);
    for (const tone of ["mineral", "accent", "graph"] as const) {
      for (const status of Object.keys(WORK_STATUS_META) as WorkStatus[]) {
        const { container, rerender, unmount } = render(<WorkStatusIcon tone={tone} status={status} workerId={23} statusSource="card" />);
        const mark = container.firstElementChild!;
        expect(mark).toHaveAttribute("data-work-status", status);
        expect(mark).toHaveAttribute("data-worker-id", "23");
        expect(mark).toHaveAttribute("data-worker-status-source", "card");
        expect(mark).not.toHaveAttribute("data-graph-mark");
        const path = mark.querySelector("path");
        if (status === "running") {
          expect(mark).toHaveClass("loading-ring", "motion-safe:animate-spin", "text-foreground");
          expect(mark.querySelectorAll("circle")).toHaveLength(2);
          expect(mark.querySelector("circle[stroke-dasharray]")).toHaveAttribute("stroke", "currentColor");
          expect(path).toBeNull();
        } else if (status === "done") {
          if (theme === "dark") expect(path?.parentElement).toHaveAttribute("color", "var(--graph-done-ink)");
          else expect(path).toHaveAttribute("stroke", "#2a6a50");
          expect(path).toHaveAttribute("d", theme === "dark" ? "m4.9 8.1 2.05 2.1 4.25-4.4" : "M5.3 8.2 7.2 10 10.7 6.2");
        } else if (["waiting", "waiting_pm", "flagged", "pending"].includes(status)) {
          const ink = status === "waiting" ? "--attention" : status === "pending" ? "--muted-foreground" : "--graph-pm-ink";
          expect(mark.children).toHaveLength(2);
          expect(path).toHaveAttribute("d", "M8 4.65v3.6l2.4 1.4");
          expect(path).toHaveAttribute("stroke", `var(${ink})`);
          expect(mark.querySelector("circle")).toHaveAttribute("stroke", `var(${ink})`);
        } else expect(container.querySelector("svg")).toBeNull();
        rerender(<WorkStatusIcon status={status} tone={tone} textOnly />);
        expect(container.querySelector("svg")).toBeNull();
        expect(container.firstElementChild).toHaveAttribute("data-work-status", status);
        unmount();
      }
    }
  });

  it("keeps distinct phone graph glyphs for user and PM waits", () => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("coarse") }));
    const markup = (status: "waiting" | "waiting_pm") => {
      const { container, unmount } = render(<WorkStatusIcon tone="graph" status={status} />);
      const svg = container.querySelector("svg[data-graph-mark]")!;
      const shape = [...svg.children].map((child) => child.outerHTML).join("");
      unmount();
      return shape;
    };
    const you = markup("waiting");
    const pm = markup("waiting_pm");
    expect(you).not.toBe("");
    expect(pm).not.toBe("");
    expect(pm).not.toBe(you);
  });
});
