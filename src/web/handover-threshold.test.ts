import { expect, it } from "vitest";
import { formatThreshold, handoverFact, parseThreshold } from "./handover-threshold.ts";

it("round trips arbitrary thresholds and accepts thousands shorthand", () => {
  for (const tokens of [256000, 256001, 749999, 800000]) expect(parseThreshold(formatThreshold(tokens))).toBe(tokens);
  for (const input of ["750", "750k", "750,000", "750000"]) expect(parseThreshold(input)).toBe(750000);
  for (const input of ["255999", "800001", "256.1", "75000", "75,0000", "4e5", ""]) expect(parseThreshold(input)).toBeNull();
});

it("shows the exact decision including unknown and older peers", () => {
  expect(handoverFact(undefined, 400000)).toEqual([]);
  expect(handoverFact(750000, undefined)).toEqual([]);
  expect(handoverFact(750000, null)[0]?.value).toBe("Known after next reply");
  expect(handoverFact(750001, 400000)[0]?.value).toBe("400k, 750,001 not used");
  expect(handoverFact(750001, 750001)[0]?.value).toBe("750,001");
});
