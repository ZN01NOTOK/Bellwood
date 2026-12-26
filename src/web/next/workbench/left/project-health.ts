import { HEALTH_FAILURE_THRESHOLD, normalizeHealthVendor, vendorLabel } from "../../../../shared/index.ts";
import type { HealthEntry } from "../../../../shared/index.ts";
import { describeFailure } from "../../../../shared/errors.ts";

export interface HealthNotice {
  readonly entries: readonly HealthEntry[];
  readonly text: string;
  readonly providers: boolean;
  readonly fresh?: boolean;
}

function providerText(entry: HealthEntry) {
  const name = vendorLabel(entry.vendor!);
  const { kind } = describeFailure(entry.lastError!, { vendor: entry.vendor ?? null });
  if (kind === "missing") return `${name} isn’t installed`;
  if (kind === "auth") return `${name} is signed out`;
  return `${name} keeps failing`;
}

export function healthNotices(entries: readonly HealthEntry[], computer: string, attempts?: WeakMap<HealthEntry, "pending" | "failed">): HealthNotice[] {
  const providers: HealthEntry[] = [];
  const notices: HealthNotice[] = [];
  for (const entry of entries) {
    if (entry.lastError === null) continue;
    if (normalizeHealthVendor(entry.module, entry.vendor)) {
      providers.push(entry);
      continue;
    }
    const level = entry.consecutiveFailures >= HEALTH_FAILURE_THRESHOLD ? "Error" : "Warning";
    const { kind } = describeFailure(entry.lastError);
    notices.push({
      entries: [entry], text: `${level}: ${entry.lastError}`,
      providers: entry.module === "driver" && (kind === "missing" || kind === "start" || kind === "auth"),
    });
  }
  const add = (group: HealthEntry[], fresh = false) => {
    if (!group.length) return;
    const issue = group.length === 1 ? providerText(group[0]!) : `Can’t use ${group.length} providers`;
    notices.push({ entries: group, text: `${issue} on ${computer}`, providers: true, fresh });
  };
  if (attempts && providers.some(entry => attempts.get(entry) === "failed")) {
    add(providers.filter(entry => attempts.has(entry)));
    add(providers.filter(entry => !attempts.has(entry)), true);
  } else {
    add(providers);
  }
  return notices;
}
