import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { VENDOR_MARK_COLORS } from "../../shared/ui-tokens.ts";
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

  it("uses a solid initial tile for an unknown vendor", () => {
    render(<VendorMark vendor="remote-model" />);
    expect(screen.getByText("R")).toHaveClass("size-4", "rounded-xs", "bg-foreground", "font-semibold");
  });
});
