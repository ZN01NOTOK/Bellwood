import { describe, expect, it } from "vitest";
import { z } from "zod";
import { DEFAULT_AGENT_VENDOR, parseDeviceRouterDigest, toDeviceRouterDigestWire, type DeviceRouterDigest } from "./index.ts";

function validDigest(): DeviceRouterDigest {
  return {
    generatedAt: 1_700_000_000_000,
    pms: [
      {
        pmId: 7,
        pmCreatedAt: 1_699_999_000_000,
        name: "Remote PM",
        vendor: "claude",
        model: "claude-sonnet-4-6",
        conversationId: 70,
        activity: "working",
        project: {
          id: 3,
          name: "infer-engine",
          description: "Inference service",
          mainFolder: "/srv/infer",
          otherFolders: ["/srv/shared"],
          catalog: {
            oneLiner: "GPU inference router",
            aliases: ["infer", "gpu"],
            focus: "Latency reduction",
            refreshedAt: 1_700_000_000_000,
          },
        },
        activeWorkers: [
          { id: 12, title: "Profile batching", activity: "working", lastSummary: "Collecting trace", readonly: true },
        ],
        activeWorkerTotal: 1,
        pendingDecisionCount: 2,
        recentBrief: "Waiting for benchmark",
        lastActiveAt: 1_700_000_000_000,
      },
    ],
    omittedPms: 0,
  };
}

describe("parseDeviceRouterDigest", () => {
  it("accepts a full DeviceRouterDigest, strips unknown future fields, and defaults omitted legacy optional fields", () => {
    const full = parseDeviceRouterDigest({
      ...validDigest(),
      futureTopField: "ignored",
      pms: [{ ...validDigest().pms[0], futurePmField: 123 }],
    });
    expect(full.ok).toBe(true);
    if (full.ok) {
      expect(full.digest).toEqual(validDigest());
      expect("futureTopField" in full.digest).toBe(false);
    }

    // Legacy minimal peer digest omitting newer optional fields normalizes to safe typed arrays and nulls.
    const legacy = parseDeviceRouterDigest({
      generatedAt: 50_000,
      pms: [{ pmId: 7, name: "远端小林", activity: "idle", pendingDecisionCount: 1 }],
    });
    expect(legacy).toEqual({
      ok: true,
      digest: {
        generatedAt: 50_000,
        pms: [
          {
            pmId: 7,
            name: "远端小林",
            vendor: DEFAULT_AGENT_VENDOR,
            model: null,
            activity: "idle",
            project: null,
            activeWorkers: [],
            activeWorkerTotal: 0,
            pendingDecisionCount: 1,
            recentBrief: null,
            lastActiveAt: null,
          },
        ],
      },
    });
  });

  it("handles a 45-PM fitted digest sized for one month of steady use", () => {
    const pms = Array.from({ length: 45 }, (_, i) => ({
      ...validDigest().pms[0]!,
      pmId: i + 1,
      name: `PM-${i + 1}`,
      project: { ...validDigest().pms[0]!.project!, id: i + 1, name: `proj-${i + 1}` },
    }));
    const res = parseDeviceRouterDigest({ generatedAt: 1_700_000_000_000, pms, omittedPms: 5 });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.digest.pms).toHaveLength(45);
      expect(res.digest.omittedPms).toBe(5);
    }
  });

  it("rejects malformed top-level values, non-array collections, and invalid nested fields", () => {
    const pm = validDigest().pms[0]!;
    const badPayloads: unknown[] = [
      null,
      [],
      "not-an-object",
      {},
      { generatedAt: 1 },
      { generatedAt: "1", pms: [] },
      { generatedAt: Number.NaN, pms: [] },
      { generatedAt: 1, pms: null },
      { generatedAt: 1, pms: "not-array" },
      { generatedAt: 1, pms: [null] },
      { generatedAt: 1, pms: [{ ...pm, pmId: "7" }] },
      { generatedAt: 1, pms: [{ ...pm, name: 123 }] },
      { generatedAt: 1, pms: [{ ...pm, activity: "invalid_activity" }] },
      { generatedAt: 1, pms: [{ ...pm, pendingDecisionCount: -1 }] },
      { generatedAt: 1, pms: [{ ...pm, activeWorkers: null }] },
      { generatedAt: 1, pms: [{ ...pm, activeWorkers: "not-array" }] },
      { generatedAt: 1, pms: [{ ...pm, activeWorkers: [{ id: "bad", title: "x", activity: "idle", lastSummary: null }] }] },
      { generatedAt: 1, pms: [{ ...pm, project: "not-an-object" }] },
      { generatedAt: 1, pms: [{ ...pm, project: { ...pm.project!, otherFolders: "not-array" } }] },
      { generatedAt: 1, pms: [{ ...pm, project: { ...pm.project!, catalog: { oneLiner: "a", aliases: "not-array", focus: "b", refreshedAt: 1 } } }] },
      { generatedAt: 1, pms: [], omittedPms: -2 },
    ];
    for (const payload of badPayloads) {
      expect(parseDeviceRouterDigest(payload)).toMatchObject({ ok: false });
    }
  });
});

describe("PM mode compatibility with mixed-version peers", () => {
  // The entry shape a peer from before PM modes were removed parses with: `mode` is required.
  const legacyPeerSchema = z.object({
    generatedAt: z.number(),
    pms: z.array(z.object({ pmId: z.number(), name: z.string(), mode: z.enum(["manage_only", "hands_on"]) }).loose()),
  });

  it("a head digest on the wire still parses on a peer whose schema requires mode", () => {
    const wire = JSON.parse(JSON.stringify(toDeviceRouterDigestWire(validDigest()))) as unknown;
    expect(legacyPeerSchema.safeParse(wire).success).toBe(true);
  });

  it("a digest without mode parses at head", () => {
    expect(parseDeviceRouterDigest(validDigest())).toEqual({ ok: true, digest: validDigest() });
  });

  it("a digest with mode from an older peer parses at head and drops the field", () => {
    const digest = validDigest();
    const legacy = { ...digest, pms: digest.pms.map((pm) => ({ ...pm, mode: "manage_only" })) };
    const parsed = parseDeviceRouterDigest(legacy);
    expect(parsed).toEqual({ ok: true, digest });
  });
});
