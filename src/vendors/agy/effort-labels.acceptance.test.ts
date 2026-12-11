import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createModelCatalogs } from "../../daemon/driver/model-catalog.ts";
import {
  buildPmModelSection,
  buildRouterModelSection,
  resolvePmModelEdit,
  resolveRouterModelEdit,
} from "../../daemon/feishu/model-picker.ts";
import { createResolveFolder } from "../../daemon/ledger/files.ts";
import { createLedger } from "../../daemon/ledger/index.ts";
import { openTestDb } from "../../daemon/store/test-helpers.ts";
import { effortOf } from "../../hub/args.ts";
import {
  AGENT_VENDORS,
  MAX_CATALOG_LABEL_CHARS,
  MAX_CATALOG_MODELS,
  agentLaunchArgs,
  bundledModelCatalog,
  checkEffort,
  completeModelCatalog,
  effortLabel,
  normalizeEffortInput,
  splitModelEffort,
  type AgentVendor,
  type ModelCatalog,
} from "../../shared/index.ts";
import { normalizeAgyAcpModelAndEffort } from "./acp-config.ts";
import { agyCatalogProbe, matchesAgyEffortTier, parseAgyModels, splitAgyLabelTier } from "./catalog.ts";

// Measured verbatim from real `agy 1.5.20` (`agy --output-format json models`, 2026-11-30).
const REAL_AGY_1_5_20_MODELS = [
  { id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)" },
  { id: "gemini-4-neon-xhigh", label: "Gemini 4 Neon (XHigh)" },
  { id: "gemini-4-neon-medium", label: "Gemini 4 Neon (Medium)" },
  { id: "gemini-4-neon-low", label: "Gemini 4 Neon (Low)" },
  { id: "gemini-4-carbon-medium", label: "Gemini 4 Carbon (Medium)" },
  { id: "gemini-4-carbon-high", label: "Gemini 4 Carbon (High)" },
  { id: "gemini-4-carbon-low", label: "Gemini 4 Carbon (Low)" },
  { id: "gemini-4-argon-medium", label: "Gemini 4 Argon (Medium)" },
  { id: "gemini-4-argon-high", label: "Gemini 4 Argon (High)" },
  { id: "gemini-4-argon-low", label: "Gemini 4 Argon (Low)" },
  { id: "gemini-4-hydrogen-high", label: "Gemini 4 Hydrogen (High)" },
  { id: "gemini-4-hydrogen-xhigh", label: "Gemini 4 Hydrogen (XHigh)" },
  { id: "gemini-4-hydrogen-medium", label: "Gemini 4 Hydrogen (Medium)" },
  { id: "gemini-4-hydrogen-low", label: "Gemini 4 Hydrogen (Low)" },
  { id: "gemini-pro-orchestrator-neon", label: "Orchestrator (Neon)" },
  { id: "gemini-pro-orchestrator", label: "Orchestrator (Carbon)" },
  { id: "gemini-pro-orchestrator-argon", label: "Orchestrator (Argon)" },
  { id: "gemini-3.8-flash-high", label: "Gemini 3.8 Flash (High)" },
  { id: "gemini-3.8-flash-medium", label: "Gemini 3.8 Flash (Medium)" },
  { id: "gemini-3.8-flash-low", label: "Gemini 3.8 Flash (Low)" },
  { id: "claude-opus-5-5-low", label: "Claude Opus 5.5 (Low)" },
  { id: "claude-opus-5-5-medium", label: "Claude Opus 5.5 (Medium)" },
  { id: "claude-opus-5-5-high", label: "Claude Opus 5.5 (High)" },
  { id: "claude-sonnet-5-5-low", label: "Claude Sonnet 5.5 (Low)" },
  { id: "claude-sonnet-5-5-medium", label: "Claude Sonnet 5.5 (Medium)" },
  { id: "claude-sonnet-5-5-high", label: "Claude Sonnet 5.5 (High)" },
  { id: "gpt-oss-120b-medium", label: "GPT-OSS 120B (Medium)" },
] as const;

const REAL_AGY_1_5_20_OUTPUT = { command: { name: "models", data: { models: REAL_AGY_1_5_20_MODELS } } };

const cleanupDirs: string[] = [];

afterEach(() => {
  for (const dir of cleanupDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  cleanupDirs.push(dir);
  return dir;
}

function buildCatalogList(agyOverride?: ModelCatalog): ModelCatalog[] {
  return AGENT_VENDORS.map((vendor) => {
    if (vendor === "agy" && agyOverride !== undefined) {
      return { ...agyOverride, availability: "available" as const };
    }
    return { ...bundledModelCatalog(vendor), availability: "available" as const };
  });
}

describe("New and changed behavior: Antigravity effort display labels", () => {
  it("S1a: splitAgyLabelTier and matchesAgyEffortTier preserve upstream casing and reject mismatched tiers", () => {
    expect(splitAgyLabelTier("Gemini 4 Neon (XHigh)")).toEqual({
      base: "Gemini 4 Neon",
      key: "xhigh",
      displayLabel: "XHigh",
    });
    expect(splitAgyLabelTier("Gemini 4 Neon (X-High)")).toEqual({
      base: "Gemini 4 Neon",
      key: "xhigh",
      displayLabel: "X-High",
    });
    expect(splitAgyLabelTier("Gemini 4 Neon (High)")).toEqual({
      base: "Gemini 4 Neon",
      key: "high",
      displayLabel: "High",
    });
    expect(splitAgyLabelTier("Plain Model")).toBeNull();
    expect(splitAgyLabelTier("Broken ()")).toBeNull();
    expect(splitAgyLabelTier("Whitespace (   )")).toBeNull();

    expect(matchesAgyEffortTier("xhigh", "XHigh")).toBe(true);
    expect(matchesAgyEffortTier("xhigh", "X-High")).toBe(true);
    expect(matchesAgyEffortTier("xhigh", "X High")).toBe(true);
    expect(matchesAgyEffortTier("xhigh", "Extra High")).toBe(true);
    expect(matchesAgyEffortTier("high", "High")).toBe(true);
    expect(matchesAgyEffortTier("high", "Low")).toBe(false);
    expect(matchesAgyEffortTier("medium", "High")).toBe(false);
  });

  it("S1b: parseAgyModels preserves real agy 1.5.20 upstream XHigh label and dynamic tier renames", () => {
    const probed = parseAgyModels(REAL_AGY_1_5_20_OUTPUT);
    expect(probed).not.toBeNull();
    expect(probed!.effortLabels).toMatchObject({
      low: "Low",
      medium: "Medium",
      high: "High",
      xhigh: "XHigh",
    });
    expect(effortLabel("xhigh", "agy", probed)).toBe("XHigh");
    expect(probed!.models.find((m) => m.id === "gemini-4-neon")?.efforts).toEqual(["low", "medium", "high", "xhigh"]);
    expect(probed!.models.find((m) => m.id === "gemini-pro-orchestrator-neon")?.efforts).toEqual([]);

    const renamed = parseAgyModels([
      { id: "gemini-4-neon-xhigh", label: "Gemini 4 Neon (X-High)" },
      { id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)" },
      { id: "gemini-9-ultra", label: "Gemini 9 (Ultra)" },
      { id: "baz-high", label: "Baz (Low)" },
    ]);
    expect(renamed).not.toBeNull();
    expect(renamed!.effortLabels?.xhigh).toBe("X-High");
    expect(renamed!.effortLabels?.ultra).toBe("Ultra");
    expect(effortLabel("xhigh", "agy", renamed)).toBe("X-High");
    expect(effortLabel("ultra", "agy", renamed)).toBe("Ultra");
    expect(renamed!.models.find((m) => m.id === "baz-high")?.efforts).toEqual([]);
  });

  it("S2a: bundled fallback catalog and effortLabel map agy xhigh to XHigh instead of Extra", () => {
    const bundled = bundledModelCatalog("agy");
    expect(bundled.effortLabels).toEqual({
      low: "Low",
      medium: "Medium",
      high: "High",
      xhigh: "XHigh",
      max: "Max",
    });
    expect(effortLabel("xhigh", "agy")).toBe("XHigh");
    expect(effortLabel("xhigh", "agy", bundled)).toBe("XHigh");
  });

  it("S2b: completeModelCatalog merges bundled fallback effortLabels under partial dynamic labels and keeps unknown vendors unchanged", () => {
    const partialRemote: ModelCatalog = {
      vendor: "agy",
      label: "Antigravity",
      source: "vendor",
      availability: "available",
      models: [{ id: "gemini-4-argon", label: "Gemini 4 Argon", description: null, efforts: ["low", "medium", "high"] }],
      defaultEfforts: null,
      defaultModel: null,
      defaultModelId: null,
      efforts: ["low", "medium", "high"],
      effortLabels: { low: "Low", high: "High Peak" },
      customModelExample: "如 gemini-4-argon",
    };
    const hydrated = completeModelCatalog(partialRemote);
    expect(hydrated.effortLabels).toMatchObject({
      low: "Low",
      medium: "Medium",
      high: "High Peak",
      xhigh: "XHigh",
      max: "Max",
    });

    const unknownVendor = {
      ...partialRemote,
      vendor: "unknown-vendor" as AgentVendor,
    };
    expect(completeModelCatalog(unknownVendor)).toBe(unknownVendor);
  });

  it("S3: Feishu PM and Router model picker cards render XHigh and persist canonical xhigh", () => {
    const probed = parseAgyModels(REAL_AGY_1_5_20_OUTPUT)!;
    for (const list of [buildCatalogList(), buildCatalogList(probed)]) {
      const pmSection = buildPmModelSection({ vendor: "agy", model: "gemini-4-neon", effort: "xhigh" }, list);
      expect(pmSection.selects.find((s) => s.field === "effort")?.options).toContainEqual({ label: "XHigh", value: "xhigh" });
      expect(pmSection.summary).toContain("**XHigh**");
      expect(pmSection.summary).not.toContain("Extra");

      const pmEdit = resolvePmModelEdit({ vendor: "agy", model: "gemini-4-neon", effort: "high" }, list, "effort", "xhigh");
      expect(pmEdit).toEqual({ ok: true, next: { vendor: "agy", model: "gemini-4-neon", effort: "xhigh" } });

      const routerSection = buildRouterModelSection(
        { vendor: "agy", model: "gemini-4-neon", effort: "xhigh", updatedAt: 1 },
        list,
      );
      expect(routerSection.selects.find((s) => s.field === "effort")?.options).toContainEqual({ label: "XHigh", value: "xhigh" });
      expect(routerSection.summary).toContain("**XHigh**");
      expect(routerSection.summary).not.toContain("Extra");

      const routerEdit = resolveRouterModelEdit(
        { vendor: "agy", model: "gemini-4-neon", effort: "high", updatedAt: 1 },
        list,
        "effort",
        "xhigh",
      );
      expect(routerEdit).toEqual({ ok: true, next: { vendor: "agy", model: "gemini-4-neon", effort: "xhigh" } });
    }
  });

  it("S4: real SQLite ledger hub models, persona edits, two-turn worker flow, and legacy rows show XHigh while storing canonical xhigh", () => {
    const db = openTestDb();
    const root = makeTempDir("agy-effort-ledger-");
    const dataHome = join(root, ".agent-hub");
    const main = join(root, "repo");
    mkdirSync(main, { recursive: true });
    let now = 1_700_000_000_000;
    const probed = parseAgyModels(REAL_AGY_1_5_20_OUTPUT)!;

    const openLedger = () =>
      createLedger(db, {
        now: () => now,
        initialSeq: 1_000,
        pmHomeRoot: join(dataHome, "pm-home"),
        dataHome,
        worktreesDir: join(dataHome, "worktrees"),
        resolveFolder: createResolveFolder({ dataHome, userHome: root }),
        models: {
          current: (vendor) => (vendor === "agy" ? probed : bundledModelCatalog(vendor)),
          availability: () => "available",
        },
      });

    let ledger = openLedger();
    try {
      const created = ledger.createPm({
        name: "Neon PM",
        persona: "",
        vendor: "agy",
        defaultModel: "gemini-4-neon",
        effort: "XHigh",
      });
      expect(created.pm.effort).toBe("xhigh");
      ledger.hubCall(created.sessionId, "project.create", { folder: main });

      const modelsProbed = ledger.hubCall(created.sessionId, "models", { vendor: "agy" }, { modelCatalogs: [probed] });
      expect(modelsProbed.data.vendors[0]?.effortLabels?.xhigh).toBe("XHigh");
      expect(modelsProbed.text).toContain("xhigh（XHigh）");
      expect(modelsProbed.text).not.toContain("Extra");

      const modelsBundled = ledger.hubCall(created.sessionId, "models", { vendor: "agy" }, { modelCatalogs: [bundledModelCatalog("agy")] });
      expect(modelsBundled.data.vendors[0]?.effortLabels?.xhigh).toBe("XHigh");
      expect(modelsBundled.text).toContain("xhigh（XHigh）");

      const started = ledger.hubCall(created.sessionId, "worker.start", {
        title: "Check Neon",
        vendor: "agy",
        model: "gemini-4-neon",
        effort: "XHigh",
        noWorktree: true,
        task: "Inspect tier labels",
      });
      expect(started.data.worker.effort).toBe("xhigh");
      const showTurn1 = ledger.hubCall(created.sessionId, "worker.show", { workerId: started.data.worker.id });
      expect(showTurn1.text).toContain("厂商 Antigravity，模型 Gemini 4 Neon，思考程度 XHigh");

      // Change PM effort from high back to XHigh while work exists: the history keeps the stored key and chat stays quiet.
      now += 1_000;
      ledger.editPersona(created.pm.id, { effort: "high" }, { kind: "user" });
      now += 1_000;
      ledger.editPersona(created.pm.id, { effort: "XHigh" }, { kind: "user" });
      expect(ledger.getPersona(created.pm.id).changes[0]).toMatchObject({ effortBefore: "high", effortAfter: "xhigh" });
      const messages = ledger.snapshot().conversations.find((c) => c.conversation.id === created.conversation.id)?.messages ?? [];
      expect(messages.some((m) => m.text.includes("思考程度"))).toBe(false);

      // Simulate a legacy row storing suffixed model ID and reopen a fresh ledger instance on the same DB.
      const legacyWorker = ledger.hubCall(created.sessionId, "worker.start", {
        title: "Legacy Neon",
        vendor: "agy",
        model: "gemini-4-neon-xhigh",
        noWorktree: true,
        task: "Check legacy row",
      });
      ledger.close();
      ledger = openLedger();
      const showLegacy = ledger.hubCall(created.sessionId, "worker.show", { workerId: legacyWorker.data.worker.id });
      expect(showLegacy.text).toContain("厂商 Antigravity，模型 Gemini 4 Neon，思考程度 XHigh");
    } finally {
      ledger.close();
      db.close();
    }
  });

  it("S5: normalizeEffortInput and hub CLI effortOf accept xhigh, XHigh, and dynamic upstream labels", () => {
    expect(normalizeEffortInput("agy", "xhigh")).toBe("xhigh");
    expect(normalizeEffortInput("agy", "XHigh")).toBe("xhigh");
    expect(normalizeEffortInput(null, "XHigh")).toBe("xhigh");
    expect(effortOf("agy", "xhigh")).toBe("xhigh");
    expect(effortOf("agy", "XHigh")).toBe("xhigh");
    expect(effortOf(undefined, "XHigh")).toBe("xhigh");

    const customCatalog = parseAgyModels([
      { id: "gemini-4-neon-xhigh", label: "Gemini 4 Neon (X-High)" },
      { id: "gemini-9-ultra", label: "Gemini 9 (Ultra)" },
    ])!;
    expect(normalizeEffortInput("agy", "X-High", customCatalog)).toBe("xhigh");
    expect(normalizeEffortInput("agy", "Ultra", customCatalog)).toBe("ultra");
  });

  it("S7: ModelCatalogs restart falls back to bundled XHigh before re-probe and picks up probed upstream labels afterward", async () => {
    let calls = 0;
    const makeCatalogs = () =>
      createModelCatalogs({
        sources: {
          agy: {
            ...agyCatalogProbe,
            query: async () => {
              calls++;
              return REAL_AGY_1_5_20_OUTPUT;
            },
          },
        },
      });

    const first = makeCatalogs();
    try {
      const list = await first.list({ vendor: "agy" });
      expect(list[0]?.effortLabels?.xhigh).toBe("XHigh");
      expect(effortLabel("xhigh", "agy", first.current("agy"))).toBe("XHigh");
      expect(calls).toBe(1);
    } finally {
      await first.close();
    }

    const restarted = makeCatalogs();
    try {
      expect(restarted.current("agy")).toBeNull();
      expect(effortLabel("xhigh", "agy", bundledModelCatalog("agy"))).toBe("XHigh");
      const list = await restarted.list({ vendor: "agy" });
      expect(list[0]?.effortLabels?.xhigh).toBe("XHigh");
      expect(calls).toBe(2);
    } finally {
      await restarted.close();
    }
  });

  it("S8: malformed agy payloads and 300-model scale stay bounded with truncated upstream tier labels", () => {
    const longBase = "M".repeat(MAX_CATALOG_LABEL_CHARS + 50);
    const malformed = parseAgyModels([
      null,
      42,
      { id: "bad model", label: "Bad (High)" },
      { id: "empty-tier-high", label: "Empty Tier ()" },
      { id: "space-tier-high", label: "Space Tier (   )" },
      { id: "baz-high", label: "Baz (Low)" },
      { id: "gemini-4-neon-xhigh", label: "Gemini 4 Neon (  XHigh  )" },
      { id: "gemini-4-neon-xhigh", label: "Gemini 4 Neon (Duplicate)" },
      { id: "long-model-high", label: `${longBase} (High)` },
    ]);
    expect(malformed).not.toBeNull();
    expect(malformed!.effortLabels?.xhigh).toBe("XHigh");
    expect(malformed!.models.find((m) => m.id === "long-model")?.label).toHaveLength(MAX_CATALOG_LABEL_CHARS);
    expect(malformed!.models.find((m) => m.id === "baz-high")?.efforts).toEqual([]);

    const manyEntries = Array.from({ length: 300 }, (_, i) => [
      { id: `model-${i}-low`, label: `Model ${i} (Low)` },
      { id: `model-${i}-xhigh`, label: `Model ${i} (XHigh)` },
    ]).flat();
    const scaled = parseAgyModels(manyEntries);
    expect(scaled).not.toBeNull();
    expect(scaled!.models).toHaveLength(MAX_CATALOG_MODELS);
    expect(scaled!.effortLabels?.xhigh).toBe("XHigh");
    for (let i = 0; i < 300; i++) {
      expect(completeModelCatalog(scaled!).effortLabels?.xhigh).toBe("XHigh");
    }
  });
});

describe("Unchanged-rule regressions: other seven vendors and canonical wire keys", () => {
  it("S6a: remaining seven vendors keep their exact effort display labels and reverse normalization", () => {
    expect(AGENT_VENDORS).toHaveLength(8);
    expect(effortLabel("xhigh", "claude")).toBe("Extra");
    expect(effortLabel("xhigh", "codex")).toBe("Extra high");
    expect(effortLabel("xhigh", "cursor")).toBe("Extra High");
    expect(effortLabel("off", "deepseek")).toBe("Off");
    expect(effortLabel("max", "deepseek")).toBe("Max");
    expect(effortLabel("xhigh", "kimi")).toBe("Xhigh");
    expect(effortLabel("xhigh", "opencode")).toBe("Xhigh");
    expect(effortLabel("xhigh", "pi")).toBe("xhigh");
    expect(effortLabel("low", "pi")).toBe("low");

    expect(normalizeEffortInput("claude", "Extra")).toBe("xhigh");
    expect(normalizeEffortInput(null, "Extra")).toBe("xhigh");
    expect(normalizeEffortInput("codex", "Extra high")).toBe("xhigh");
    expect(normalizeEffortInput("codex", "Extra High")).toBe("xhigh");
    expect(normalizeEffortInput("deepseek", "Off")).toBe("off");
    expect(normalizeEffortInput("pi", "xhigh")).toBe("xhigh");
    expect(normalizeEffortInput("claude", "LOW")).toBe("LOW");
    expect(checkEffort("claude", "LOW")).not.toBeNull();
  });

  it("S6b: Antigravity canonical wire keys, launch args, and ACP thought_level normalization stay xhigh", () => {
    expect(splitModelEffort("agy", "gemini-4-neon-xhigh", null)).toEqual({
      model: "gemini-4-neon",
      effort: "xhigh",
    });
    expect(agentLaunchArgs({ vendor: "agy", model: "gemini-4-neon", effort: "xhigh" })).toEqual([
      "--model",
      "gemini-4-neon-xhigh",
    ]);
    expect(
      normalizeAgyAcpModelAndEffort({
        model: "gemini-4-neon-xhigh",
        effort: null,
        options: [
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: "gemini-4-neon",
            options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }],
          },
          {
            id: "thought_level",
            name: "Thinking Level",
            category: "thought_level",
            type: "select",
            currentValue: "high",
            options: [
              { value: "low", name: "Low" },
              { value: "medium", name: "Medium" },
              { value: "high", name: "High" },
              { value: "xhigh", name: "XHigh" },
            ],
          },
        ],
      }),
    ).toEqual({ model: "gemini-4-neon", effort: "xhigh" });
  });
});
