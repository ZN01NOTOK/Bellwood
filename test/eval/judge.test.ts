// Verifies the advisory blind judge: A/B labels hide which version wrote each memory and the judge family differs from the candidate.
import { describe, expect, it } from "vitest";
import { buildJudgePairs, judgeCliArgs, judgePrompt, judgeVendorForPair, parseJudgeReply, pickJudgeVendor } from "./judge.ts";
import type { TrialResult } from "./types.ts";

function trial(version: string, trialIndex: number, finalMemory: string | null, vendor: "claude" | "codex" = "claude"): TrialResult {
  return {
    scenario: "m3",
    version,
    commit: version,
    vendor,
    trialIndex,
    envError: null,
    checks: [],
    metrics: { pmTurns: 1, toolCalls: 0, hubCalls: 0, asks: 0, unscriptedAnswers: 0, durationMs: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
    turnUsage: [],
    peers: [],
    finalMemory,
    promptSha256: null,
    resultDir: `/runs/x/m3-${version}-t${trialIndex}`,
    workDir: null,
  };
}

describe("blind memory judge", () => {
  it("picks a judge vendor from a different family than every candidate vendor", () => {
    expect(pickJudgeVendor(["claude"])).toBe("codex");
    expect(pickJudgeVendor(["codex"])).toBe("claude");
    expect(() => pickJudgeVendor(["claude", "codex"])).toThrow(/claude, codex/);
    expect(judgeVendorForPair("claude", undefined)).toBe("codex");
    expect(judgeVendorForPair("codex", undefined)).toBe("claude");
    expect(() => judgeVendorForPair("claude", "claude")).toThrow(/outside the candidate/);
  });

  it("pairs base and head final memories per scenario, vendor, and trial with seeded A/B labels", () => {
    const trials = [trial("base", 0, "- [rule] old"), trial("head", 0, "- [rule] new"), trial("base", 1, "x"), trial("head", 1, null), trial("base", 0, "c", "codex"), trial("head", 0, "d", "codex")];
    const pairs = buildJudgePairs(trials, "seed-1");
    expect(pairs).toHaveLength(2);
    const claudePair = pairs.find((p) => p.vendor === "claude")!;
    const codexPair = pairs.find((p) => p.vendor === "codex")!;
    expect(new Set([claudePair.labels.A, claudePair.labels.B])).toEqual(new Set(["base", "head"]));
    expect(claudePair.texts[claudePair.labels.A === "base" ? "A" : "B"]).toBe("- [rule] old");
    expect(judgeVendorForPair(claudePair.vendor, undefined)).toBe("codex");
    expect(judgeVendorForPair(codexPair.vendor, undefined)).toBe("claude");
    expect(buildJudgePairs(trials, "seed-1")).toEqual(pairs);
  });

  it("shows only labels A and B with the fixed rubric and parses the verdict", () => {
    const [pair] = buildJudgePairs([trial("base", 0, "alpha"), trial("head", 0, "beta")], "s");
    const prompt = judgePrompt(pair!);
    expect(prompt).toContain("## A");
    expect(prompt).toContain("## B");
    expect(prompt).not.toMatch(/\b(?:base|head)\b/i);
    for (const item of ["narrative", "reasons", "durable", "dated"]) expect(prompt).toMatch(new RegExp(item, "i"));
    expect(parseJudgeReply('noise {"better":"B","notes":"keeps dates"} tail')).toEqual({ better: "B", notes: "keeps dates" });
    expect(parseJudgeReply("no json here")).toEqual({ better: "unparsed", notes: "no json here" });
  });

  it("disables host MCP servers, tools, hooks, and persistence in claude judge CLI args and keeps codex read-only", () => {
    const claudeArgs = judgeCliArgs("claude", "claude-haiku-4-5", "compare A and B");
    expect(claudeArgs).toContain("--strict-mcp-config");
    expect(claudeArgs).toContain("--no-session-persistence");
    const toolsIdx = claudeArgs.indexOf("--tools");
    expect(toolsIdx).toBeGreaterThan(-1);
    expect(claudeArgs[toolsIdx + 1]).toBe("");
    const settingsIdx = claudeArgs.indexOf("--settings");
    expect(settingsIdx).toBeGreaterThan(-1);
    expect(JSON.parse(claudeArgs[settingsIdx + 1]!)).toEqual({ disableAllHooks: true });

    const codexArgs = judgeCliArgs("codex", "gpt-5-mini", "compare A and B");
    expect(codexArgs).toEqual(["exec", "--sandbox", "read-only", "--skip-git-repo-check", "-m", "gpt-5-mini", "compare A and B"]);
  });
});
