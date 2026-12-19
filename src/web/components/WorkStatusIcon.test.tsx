import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { WorkStatusIcon } from "./WorkStatusIcon.tsx";

describe("WorkStatusIcon", () => {
  it("draws waiting on you and waiting on the PM as different graph glyphs, not only two shades of amber", () => {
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
