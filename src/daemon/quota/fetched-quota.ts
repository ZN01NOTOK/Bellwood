import { FETCHED_QUOTA_TIMEOUT_MS, type AgentVendor, type FetchedQuotaSpec, type QuotaResponse } from "../../shared/index.ts";
import { runShortSubcommand } from "../../vendors/_common/setup/file-helpers.ts";

export function parseFetchedQuota(text: string, spec: FetchedQuotaSpec, vendor: AgentVendor): QuotaResponse {
  const groups: QuotaResponse["groups"] = spec.groups.map((g) => ({ vendor, id: g.key, windows: {} }));
  for (const line of text.split(/\r?\n/)) {
    const [groupName, windowName, remaining, resets] = line.split("\t").map((cell) => cell.trim());
    const index = spec.groups.findIndex((g) => g.match === groupName);
    const key = windowName === undefined ? undefined : spec.windows[windowName];
    const percent = Number.parseFloat(remaining ?? "");
    if (index < 0 || key === undefined || !Number.isFinite(percent)) continue;
    const resetMs = Date.parse(resets ?? "");
    groups[index]!.windows[key] = {
      utilization: 1 - Math.min(100, Math.max(0, percent)) / 100,
      resetsAt: Number.isFinite(resetMs) ? resetMs / 1000 : 0,
      status: "allowed",
    };
  }
  return { groups: groups.filter((g) => Object.keys(g.windows).length > 0) };
}

export interface QueryFetchedQuotaOptions {
  vendor: AgentVendor;
  path: string;
  spec: FetchedQuotaSpec;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export async function queryFetchedQuota(options: QueryFetchedQuotaOptions): Promise<QuotaResponse | null> {
  const { vendor, path, spec, cwd, env, signal, timeoutMs = FETCHED_QUOTA_TIMEOUT_MS } = options;
  const { code, stdout, stderr } = await runShortSubcommand(path, spec.args, { cwd, env, timeoutMs, signal, stopOnStderr: spec.signedOut, purpose: `probe:${vendor}-quota` });
  if (spec.signedOut.test(stderr)) return null;
  if (code !== 0) throw new Error(`Could not read ${vendor} quota`);
  return stdout.trim() === "" ? null : parseFetchedQuota(stdout, spec, vendor);
}
