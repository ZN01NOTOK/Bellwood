import { expect, it } from "vitest";
import { TRIGGER_COMMAND_MAX_CHARS } from "../shared/limits.ts";
import { UsageError } from "./args.ts";
import { parseCommand } from "./parse.ts";
import { renderHelpIndex, renderScopedHelp, HUB_CLI_REGISTRY } from "./registry.ts";

const add = ["add", "--name", "Check", "--stdin"];
const report = ["--event", "report"];

it("explains replacement, dry runs and the network boundary in trigger help", () => {
  expect(renderHelpIndex()).toContain("trigger test");
  const help = renderScopedHelp(HUB_CLI_REGISTRY.filter(entry => entry.group === "trigger"));
  for (const phrase of ["--event report", "--serial", "--nth", "--check", "Read-only sandboxes can use the network", "owner-trusted", "replaces all conditions", "No scripts"]) {
    expect(help).toContain(phrase);
  }
});

const parse = (...args: string[]) => parseCommand(["trigger", ...args], {}, "/tmp");

it("keeps the full event separate from command and lifetime fields", () => {
  expect(parse(...add, ...report, "--role", "research", "--status", "done", "--serial", "3", "--group-id", "7",
    "--expires", "2h", "--max-per-hour", "4")).toEqual({
    command: "trigger.add", textSource: { kind: "stdin" }, textField: "body",
    body: { name: "Check", event: { kind: "report", role: "research", status: "done", serial: 3, groupId: 7 }, expiresMs: 7200000, maxPerHour: 4 },
  });
  expect(parse("edit", "3", ...report, "--nth", "4", "--check", "inspect --latest").body)
    .toEqual({ triggerId: 3, event: { kind: "report", nth: 4, check: "inspect --latest" } });
  for (const kind of ["worker-brief", "review-result", "turn-failed", "before-worker-start"]) {
    expect(parse(...add, "--event", kind).body).toEqual({ name: "Check", event: { kind } });
  }
  expect(parse("test", "--event", "turn-failed", "--wake").body).toEqual({ event: { kind: "turn-failed", wake: true } });
});

it("rejects invalid conditions through the shared event validator", () => {
  for (const flags of [
    ["--event", "listen"], [...report, "--check", "x".repeat(TRIGGER_COMMAND_MAX_CHARS + 1)],
    [...report, "--status", "bogus"], [...report, "--nth", "1"], [...report, "--serial", "3", "--nth", "2"],
    ["--event", "worker-brief", "--check", "inspect"], ["--event", "before-worker-start", "--check", "inspect"],
  ]) expect(() => parse(...add, ...flags), flags.join(" ")).toThrow(UsageError);
});

it("rejects ambiguous or invalid sources locally", () => {
  for (const flags of [
    [...report, ...report], [...report, "--on", "listen"], [...report, "--once"], [...report, "--graph", "1"], [...report, "--worker", "1"],
    [...report, "--expires", "721h"], [...report, "--max-per-hour", "61"], [...report, "--serial", "2.0"],
    [...report, "--group-id", "0"], ["--on", "listen", "--wake"],
  ]) expect(() => parse(...add, ...flags), flags.join(" ")).toThrow(UsageError);
  for (const args of [["edit", "1", "--role", "research"], ["edit", "1", ...report, "--name", " "], ["edit", "1", ...report, "--on", "x"], ["test"], ["test", "1", ...report],
    ["test", "1", "--wake"], ["test", "--on", "listen"], ["test", ...report, "--stdin"], ["test", "1", "2"]]) {
    expect(() => parse(...args), args.join(" ")).toThrow(UsageError);
  }
});
