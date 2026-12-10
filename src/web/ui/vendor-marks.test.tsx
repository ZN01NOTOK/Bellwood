import { render } from "@testing-library/react";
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

  it("renders a decorative SVG data URL tile with zero DOM text for unknown vendors", () => {
    const { container } = render(<VendorMark vendor="remote-model" />);
    expect(container.textContent).toBe("");
    const img = container.querySelector("img")!;
    expect(img).toHaveAttribute("alt", "");
    expect(img).toHaveAttribute("aria-hidden", "true");
    expect(img).toHaveAttribute("draggable", "false");
    expect(img).toHaveClass("size-4", "shrink-0");
    const src = img.getAttribute("src") ?? "";
    expect(src).toMatch(/^data:image\/svg\+xml,/);
    expect(decodeURIComponent(src)).toContain(">R</text>");
  });

  it("escapes XML special characters and falls back to ? for blank unknown vendor names", () => {
    const { container: special } = render(<VendorMark vendor="<acme>" />);
    const specialSvg = decodeURIComponent(special.querySelector("img")?.getAttribute("src") ?? "");
    expect(specialSvg).toContain(">&lt;</text>");
    expect(special.textContent).toBe("");

    const { container: blank } = render(<VendorMark vendor="   " />);
    const blankSvg = decodeURIComponent(blank.querySelector("img")?.getAttribute("src") ?? "");
    expect(blankSvg).toContain(">?</text>");
  });
});
