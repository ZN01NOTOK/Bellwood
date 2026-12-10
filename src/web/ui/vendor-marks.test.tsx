import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { VENDOR_MARK_COLORS, VENDOR_MARK_SHAPE_INDEX } from "../../shared/ui-tokens.ts";
import { VendorMark } from "./vendor-marks.tsx";

describe("VendorMark", () => {
  it("renders a colored mark for every registered vendor", () => {
    const vendors = Object.keys(VENDOR_MARK_COLORS);
    const { container } = render(<>{vendors.map((vendor) => <VendorMark key={vendor} vendor={vendor} />)}</>);
    const marks = container.querySelectorAll("svg");
    expect(marks).toHaveLength(vendors.length);
    for (const mark of marks) {
      expect(mark).toHaveAttribute("viewBox", "0 0 24 24");
      expect(mark.children.length).toBeGreaterThan(0);
    }
  });

  it("keeps the four-color star and six- and eightfold marks geometrically aligned", () => {
    const vendors = Object.keys(VENDOR_MARK_COLORS);
    const { container } = render(<>{vendors.map((vendor) => <VendorMark key={vendor} vendor={vendor} />)}</>);
    const marks = container.querySelectorAll("svg");
    const claudeTransforms = Array.from(marks[VENDOR_MARK_SHAPE_INDEX.claude]!.querySelectorAll("path"), (path) => path.getAttribute("transform"));
    const codexTransforms = Array.from(marks[VENDOR_MARK_SHAPE_INDEX.codex]!.querySelectorAll("path"), (path) => path.getAttribute("transform"));
    const agyFills = Array.from(marks[VENDOR_MARK_SHAPE_INDEX.agy]!.querySelectorAll("path"), (path) => path.getAttribute("fill"));
    expect(claudeTransforms).toEqual(Array.from({ length: 8 }, (_, i) => `rotate(${i * 45} 12 12)`));
    expect(codexTransforms).toEqual(Array.from({ length: 6 }, (_, i) => `rotate(${i * 60} 12 12)`));
    expect(agyFills).toEqual(["#ea4335", "#4285f4", "#34a853", "#fbbc04"]);
  });

  it("uses a solid initial tile for an unknown vendor", () => {
    render(<VendorMark vendor="remote-model" />);
    expect(screen.getByText("R")).toHaveClass("size-4", "rounded-xs", "bg-foreground", "font-semibold");
  });
});
