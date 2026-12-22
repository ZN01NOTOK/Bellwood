import type { AgentVendor, ModelCatalog } from "../../../src/shared/index.ts";

export const ASK = { text: "上游失败结果缓存多久？", answers: ["缩短到 60 秒", "保持 10 分钟"] } as const;
export const LONG_NAME = "checkout-backend-migration-and-review-2026";
export const MEMORY = "用中文回复，代码注释用英文。\n改接口前先问我。";

const catalog = (vendor: AgentVendor, label: string, models: readonly string[], efforts: Readonly<Record<string, string>>, more: Partial<ModelCatalog> = {}): ModelCatalog => ({
  vendor,
  label,
  source: "vendor",
  availability: "available",
  models: models.map((name) => ({ id: name.toLowerCase().replaceAll(" ", "-"), label: name, description: null, efforts: null })),
  defaultEfforts: null,
  defaultModel: null,
  defaultModelId: null,
  efforts: Object.keys(efforts),
  effortLabels: efforts,
  customModelExample: null,
  ...more,
});

const THREE = { low: "Low", medium: "Medium", high: "High" };

export const CATALOGS: readonly ModelCatalog[] = [
  catalog("claude", "Claude Code", ["Fable", "Opus", "Sonnet", "Haiku"], { ...THREE, xhigh: "Extra", max: "Max" }, { customModelExample: "claude-opus-5-5" }),
  catalog("codex", "Codex", ["GPT-6.1-Sol", "GPT-6-Astra", "GPT-6.1 Terra", "GPT-6-Luna"], { ...THREE, xhigh: "Extra high", max: "Max", ultra: "Ultra" }),
  catalog("agy", "Antigravity", ["Gemini 4 Neon", "Gemini 4 Carbon", "Gemini 4 Hydrogen"], THREE),
  catalog("kimi", "Kimi Code", ["Kimi K3"], THREE, { availability: "signed_out" }),
];

export const LOADING_CATALOGS: readonly ModelCatalog[] = CATALOGS.map((entry) => ({ ...entry, source: "bundled", probing: true }));
