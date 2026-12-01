import { expect, it } from "vitest";
import { winPathEntries } from "./path-entries.ts";

it("trims, unquotes and drops empty and relative Windows PATH entries", () => {
  expect(winPathEntries(String.raw` "C:\Program Files\nodejs" ;;C:\bin;tools;"";"D:\a b"`)).toEqual([
    String.raw`C:\Program Files\nodejs`, String.raw`C:\bin`, String.raw`D:\a b`,
  ]);
  expect(winPathEntries(undefined)).toEqual([]);
});
