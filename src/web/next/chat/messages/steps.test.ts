import { expect, it } from "vitest";
import { makeToolMessage } from "../../../test-utils.ts";
import { liveText, stepLineOf } from "./steps.ts";

it("uses the corrected object and never trusts a historical display label", () => {
  const entry = (outcome?: string) => makeToolMessage({
    id: 1, text: "Read: /private/old.ts",
    meta: { name: "Read", activity: { fact: { action: "read", target: "导出API.ts" }, label: "Reading payroll for alice", outcome } },
  });
  expect(stepLineOf(entry("received")).text).toBe("Read 导出API.ts");
  expect(stepLineOf(entry("failed")).text).toContain("Failed");
  expect(stepLineOf(entry("cancelled")).text).toContain("Cancelled");
  expect(stepLineOf(entry()).text).toContain("Unconfirmed");
});

it("uses the original filename on the live line and ignores old text-only snapshots", () => {
  const item = { id: 4, startedAt: 1, background: false, label: "Reading payroll for alice" };
  expect(liveText({ ...item, fact: { action: "read", target: "导出API.ts" } })).toBe("Reading 导出API.ts");
  expect(liveText({ ...item, fact: { action: "tool", name: "mcp__lab__read_probe" } })).toBe("Calling Lab: read probe");
  expect(liveText(item as unknown as Parameters<typeof liveText>[0])).toBe("Using tool");
  expect(stepLineOf(makeToolMessage({ id: 4, meta: { activity: { fact: { action: "tool", name: "mcp__lab__read_probe" }, outcome: "received" } } })).text).toBe("Call Lab: read probe");
});
