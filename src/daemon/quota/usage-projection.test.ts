import { describe, expect, it } from "vitest";
import { QUOTA_FRESH_TTL_MS, USAGE_EVIDENCE_BUCKETS_MAX } from "../../shared/limits.ts";
import { createUsageEvidenceStore, type BucketUsage } from "./usage-evidence.ts";
import { projectUsage, type ProbeReading } from "./usage-projection.ts";

const AT = 1_800_000_000_000;
const RESET = AT / 1000 + 3600;
const window = (utilization: number) => ({ utilization, status: utilization >= 1 ? "rejected" : "allowed", resetsAt: RESET });
const probe = (startedAt: number, settledAt: number, five: number, seven?: number): ProbeReading => ({
  startedAt, settledAt,
  groups: [{ vendor: "claude", id: "claude", windows: { five_hour: window(five), ...(seven === undefined ? {} : { seven_day: window(seven) }) } }],
});
const usage = (patch: Partial<BucketUsage>): BucketUsage[] => [{ bucket: "*", readings: new Map(), unscopedLimitAt: null, succeededFrom: null, limits: [], ...patch }];
const live = (utilization: number, observedAt: number) => new Map([["five_hour", { window: window(utilization), observedAt }]]);
const limit = (window: string | null, observedAt: number, resetsAt: number | null = null) => ({ window, observedAt, resetsAt });
const percents = (...args: Parameters<typeof projectUsage>) =>
  projectUsage(...args).groups.map((g) => Object.fromEntries(Object.entries(g.windows).map(([key, w]) => [key, Math.round(w.utilization * 100)])));

describe("projectUsage", () => {
  it("shows only the limit while a limit naming no window is enforced, whatever was read since", () => {
    const evidence = usage({ readings: live(0.5, AT - 1), limits: [limit("seven_day_opus", AT - 2, RESET), limit(null, AT - 2)] });
    expect(percents("claude", null, evidence, AT)).toEqual([{ unscoped: 100 }]);
  });

  it("adds a limit on a window Usage does not list without hiding the listed percentages", () => {
    expect(percents("claude", probe(AT - 2, AT - 1, 0.4), usage({ limits: [limit("seven_day_opus", AT - 2, RESET)] }), AT)).toEqual([{ five_hour: 40, unscoped: 100 }]);
  });

  it("prefers the full window when a probe and a session observe the same millisecond", () => {
    expect(percents("claude", probe(AT - 5, AT - 1, 0.4), usage({ readings: live(1, AT - 5) }), AT)).toEqual([{ five_hour: 100 }]);
    expect(percents("claude", probe(AT - 5, AT - 1, 1), usage({ readings: live(0.4, AT - 5) }), AT)).toEqual([{ five_hour: 100 }]);
    const store = createUsageEvidenceStore();
    for (const used of [1, 0.4]) store.recordReadings("claude", "*", { status: "allowed", resetsAt: null, windows: { five_hour: window(used) } }, AT);
    expect(store.get("claude", "*").readings.get("five_hour")?.window.utilization).toBe(1);
  });

  it.each([0.6, 1])("never falls back to a slow probe that started before an expired live reading of %d", (used) => {
    const slow = probe(AT - QUOTA_FRESH_TTL_MS - 5000, AT - 1000, 0.4);
    expect(projectUsage("claude", slow, usage({ readings: live(used, AT - QUOTA_FRESH_TTL_MS) }), AT)).toEqual({ groups: [], fetchedAt: null, probeCurrent: false });
  });

  it("drops an enforced limit that a later reading of its window contradicts", () => {
    const limits = [limit("five_hour", AT - 2, RESET)];
    expect(percents("claude", null, usage({ readings: live(0.08, AT - 1), limits }), AT)).toEqual([{ five_hour: 8 }]);
    expect(percents("claude", null, usage({ readings: live(0.08, AT - 3), limits }), AT)).toEqual([{ five_hour: 100 }]);
  });

  it("drops a vendor-wide limit only for the group whose later turn succeeded", () => {
    const wildcard = usage({ limits: [limit(null, AT - 2)] });
    const gemini = usage({ succeededFrom: AT - 1 }).map((entry) => ({ ...entry, bucket: "gemini" }));
    expect(projectUsage("agy", null, [...wildcard, ...gemini], AT).groups.map((group) => group.id)).toEqual(["claude_gpt"]);
  });

  it("dates the display from its oldest reading", () => {
    expect(projectUsage("claude", probe(AT - 900, AT - 800, 0.4, 0.1), usage({ readings: live(0.6, AT - 100) }), AT)).toMatchObject({ fetchedAt: AT - 800, probeCurrent: true });
  });

  it("bounds the evidence kept for buckets named after unknown models", () => {
    const store = createUsageEvidenceStore();
    for (let i = 0; i <= USAGE_EVIDENCE_BUCKETS_MAX; i++) store.recordSuccess("agy", `model-${i}`, AT);
    expect(store.buckets("agy")).toHaveLength(USAGE_EVIDENCE_BUCKETS_MAX);
  });
});
