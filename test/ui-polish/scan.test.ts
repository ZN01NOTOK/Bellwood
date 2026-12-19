import { describe, expect, it } from "vitest";
import { desktopSpec, scanPlan } from "./scan-spec.ts";

describe("desktop design decisions", () => {
  it("pins the approved reading roles and geometry independently of token changes", () => {
    expect(desktopSpec("md", "light", false)).toMatchObject({
      root: 16, body: 15, draft: 15, code: 14, secondary: 13.5, metadata: 12, weight: 400,
      markdownLeading: 1.65, bubbleLeading: 1.625, action: 32, shell: 28, field: 12, dialog: 20, pill: 9999,
      focus: "rgb(120, 120, 120)", on: "rgb(56, 131, 250)", off: "rgb(138, 138, 138)",
    });
    expect(desktopSpec("xl", "dark", false)).toMatchObject({
      root: 19, body: 17.8125, draft: 17.8125, code: 16.625, action: 38,
      focus: "rgb(146, 146, 146)", on: "rgb(56, 131, 250)", off: "rgb(112, 112, 112)",
    });
    expect(desktopSpec("md", "light", true)).toMatchObject({ draft: 16, body: 15, target: 44 });
  });

  it("requires both themes, desktop sizes, scales and actual scenes", () => {
    for (const id of ["pm", "worker", "side-chat", "router", "new-pm", "profile", "memory", "settings", "stop", "markdown"]) {
      const jobs = scanPlan([id], true);
      const matrix = jobs.filter(j => !j.touch).map(j => [j.theme, j.scale, j.viewport].join("/"));
      expect(new Set(matrix).size).toBe(8);
      expect(scanPlan([id], false).map(j => j.theme)).toEqual(expect.arrayContaining(["light", "dark"]));
    }
    expect(scanPlan(undefined, false).some(j => j.touch)).toBe(true);
    expect(() => scanPlan(["pm", "missing"], false)).toThrow(/missing/);
    expect(() => scanPlan([], false)).toThrow();
  });
});
