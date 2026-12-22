import { render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DARK_COLORS, SOLID_COLOR_TOKENS } from "../../shared/ui-tokens.ts";
import { contrastRatio } from "../lib/palette.ts";
import { Switch } from "./switch.tsx";

const THUMB = "--preferences-thumb";

describe("switch pending glyph", () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([["light", SOLID_COLOR_TOKENS], ["dark", DARK_COLORS]] as const)(
    "resolves the %s pending arc from a token at 3:1 on the white thumb",
    (_name, palette) => {
      vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
      const { container } = render(<Switch checked onCheckedChange={() => {}} aria-busy="true" />);
      const arc = container.querySelector("button svg");
      expect(arc).not.toBeNull();
      const stroke = arc!.getAttribute("stroke") ?? "";
      const match = /^var\((--[\w-]+)\)$/.exec(stroke);
      expect(match, stroke).not.toBeNull();
      const ink = (palette as Record<string, string>)[match![1]!];
      const thumb = (palette as Record<string, string>)[THUMB];
      expect(ink, match![1]).toBeDefined();
      expect(contrastRatio(ink!, thumb!)).toBeGreaterThanOrEqual(3);
    },
  );
});
