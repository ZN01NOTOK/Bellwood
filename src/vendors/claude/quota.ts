import type { QuotaResponse } from "../../shared/index.ts";
import type { VendorQuotaQuery } from "../daemon-types.ts";
import { queryClaudeControl } from "./catalog.ts";
import spec from "./spec.ts";

function parseClaudeQuota(usage: Record<string, unknown>): QuotaResponse {
  const limits = usage.rate_limits;
  if (usage.rate_limits_available !== true || typeof limits !== "object" || limits === null) return { groups: [] };
  const windows: QuotaResponse["groups"][number]["windows"] = {};
  for (const key of spec.quota!.windows) {
    const entry = (limits as Record<string, unknown>)[key];
    if (typeof entry !== "object" || entry === null) continue;
    const { utilization, resets_at, status } = entry as Record<string, unknown>;
    if (typeof utilization !== "number" || !Number.isFinite(utilization)) continue;
    const resets = typeof resets_at === "string" ? Date.parse(resets_at) : NaN;
    const state = utilization >= 100 ? "rejected" : typeof status === "string" ? status : "allowed";
    windows[key] = { utilization: state === "rejected" ? 1 : utilization / 100, resetsAt: Number.isFinite(resets) ? resets / 1000 : 0, status: state };
  }
  return { groups: Object.keys(windows).length > 0 ? [{ vendor: spec.id, id: spec.id, windows }] : [] };
}

export async function queryClaudeQuota({ path, ...options }: VendorQuotaQuery): Promise<QuotaResponse | null> {
  const usage = await queryClaudeControl({ ...options, claudePath: path }, "get_usage");
  return usage.rate_limits_available === false ? null : parseClaudeQuota(usage);
}
