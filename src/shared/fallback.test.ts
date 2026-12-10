import { describe, expect, it } from "vitest";
import { effectiveFallback } from "./fallback.ts";

describe("effectiveFallback", () => {
  it("follows the computer default unless the PM overrides or turns it off", () => {
    expect(effectiveFallback(undefined, undefined)).toBeNull();
    expect(effectiveFallback("default", "codex")).toBe("codex");
    expect(effectiveFallback(undefined, "codex")).toBe("codex");
    expect(effectiveFallback("off", "codex")).toBeNull();
    expect(effectiveFallback("agy", "off")).toBe("agy");
  });
});
