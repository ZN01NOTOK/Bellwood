import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { VENDOR_MARK_URLS, VendorMark } from "./vendor-marks.tsx";

describe("VendorMark", () => {
  it("renders every official vendor mark as a decorative image", () => {
    const vendors = Object.keys(VENDOR_MARK_URLS);
    const { container } = render(<>{vendors.map((vendor) => <VendorMark key={vendor} vendor={vendor} />)}</>);
    const marks = container.querySelectorAll("img");
    expect(marks).toHaveLength(vendors.length);
    for (const mark of marks) {
      expect(mark).toHaveAttribute("src", expect.stringMatching(/^data:image\/svg\+xml/));
      expect(mark).toHaveAttribute("alt", "");
      expect(mark).toHaveAttribute("aria-hidden", "true");
      expect(mark).toHaveAttribute("draggable", "false");
      expect(mark).toHaveClass("size-4", "shrink-0");
    }
  });

  it("uses a solid initial tile for an unknown vendor", () => {
    render(<VendorMark vendor="remote-model" />);
    expect(screen.getByText("R")).toHaveClass("size-4", "rounded-xs", "bg-foreground", "font-semibold");
  });
});
