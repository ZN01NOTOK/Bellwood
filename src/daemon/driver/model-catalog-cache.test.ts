import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  AGENT_VENDORS,
  API_PATHS,
  MODEL_CATALOG_CACHE_MAX_AGE_MS,
  MODEL_CATALOG_CACHE_MAX_BYTES,
  MODEL_CATALOG_FINGERPRINT_COOLDOWN_MS,
  bundledModelCatalog,
  type AgentVendor,
  type ModelCatalog,
  type ModelsResponse,
} from "../../shared/index.ts";
import { createUiServer } from "../ui-server/server.ts";
import { FakeLedger } from "../ui-server/fake-ledger.ts";
import { MODEL_CATALOG_CACHE_SCHEMA_VERSION, loadPersistedModelCatalogs, savePersistedModelCatalogs } from "./model-catalog-cache.ts";
import { createModelCatalogs, type VendorCatalogSource } from "./model-catalog.ts";

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function liveCatalog(vendor: AgentVendor, modelId: string, label: string): ModelCatalog {
  return {
    ...bundledModelCatalog(vendor),
    source: "vendor",
    availability: "available",
    models: [{ id: modelId, label, description: null, efforts: ["low", "medium", "high"] }],
    defaultModel: label,
    defaultModelId: modelId,
    defaultEfforts: ["low", "medium", "high"],
  };
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("model catalog disk persistence and invalidation", () => {
  it("persists non-degraded live catalogs for all 8 vendors with 0600 permissions and restores them across restarts without re-probing", async () => {
    const dir = makeTempDir("hub-model-cache-");
    const cacheFile = join(dir, "state", "model-catalog-cache.json");
    let now = 10_000_000;
    const probes1 = new Map<AgentVendor, number>();
    const sources1: Partial<Record<AgentVendor, VendorCatalogSource>> = {};

    for (const vendor of AGENT_VENDORS) {
      sources1[vendor] = {
        installed: () => true,
        fingerprint: () => ({ inputs: `fp-${vendor}-v1`, probeState: `ps-${vendor}-v1` }),
        query: async () => {
          probes1.set(vendor, (probes1.get(vendor) ?? 0) + 1);
          return `${vendor}-live-v1`;
        },
        parse: (raw) => liveCatalog(vendor, String(raw), `${vendor.toUpperCase()} Live V1`),
      };
    }

    const first = createModelCatalogs({ sources: sources1, cacheFile, now: () => now });
    onTestFinished(() => first.close());
    const initial = await first.list();
    expect(initial).toHaveLength(AGENT_VENDORS.length);
    for (const vendor of AGENT_VENDORS) {
      expect(probes1.get(vendor)).toBe(1);
      expect(initial.find((c) => c.vendor === vendor)?.models[0]?.id).toBe(`${vendor}-live-v1`);
    }
    await first.close();

    if (process.platform !== "win32") {
      expect(statSync(cacheFile).mode & 0o777).toBe(0o600);
    }
    const rawJson = JSON.parse(readFileSync(cacheFile, "utf8")) as { version: number; vendors: Record<string, { probedAt: number; inputs: string }> };
    expect(rawJson.version).toBe(MODEL_CATALOG_CACHE_SCHEMA_VERSION);
    expect(Object.keys(rawJson.vendors).sort()).toEqual([...AGENT_VENDORS].sort());
    expect(rawJson.vendors.agy?.probedAt).toBe(now);
    expect(rawJson.vendors.agy?.inputs).toBe("fp-agy-v1");

    // Second daemon boot: same fingerprints -> instant warm hit, zero queries, availability left unknown until ensureUsable probes.
    const probes2 = new Map<AgentVendor, number>();
    const sources2: Partial<Record<AgentVendor, VendorCatalogSource>> = {};
    for (const vendor of AGENT_VENDORS) {
      sources2[vendor] = {
        installed: () => true,
        fingerprint: () => ({ inputs: `fp-${vendor}-v1`, probeState: `ps-${vendor}-v1` }),
        query: async () => {
          probes2.set(vendor, (probes2.get(vendor) ?? 0) + 1);
          if (vendor === "codex") throw new Error("Please sign in to view available models");
          return `${vendor}-live-v2`;
        },
        parse: (raw) => liveCatalog(vendor, String(raw), `${vendor.toUpperCase()} Live V2`),
      };
    }

    now += 60_000;
    const second = createModelCatalogs({ sources: sources2, cacheFile, now: () => now });
    onTestFinished(() => second.close());

    for (const vendor of AGENT_VENDORS) {
      expect(second.current(vendor)?.models[0]?.id).toBe(`${vendor}-live-v1`);
      expect(second.availability(vendor)).toBe("unknown");
    }
    const warm = await second.list({ waitMs: 0 });
    for (const vendor of AGENT_VENDORS) {
      const cat = warm.find((c) => c.vendor === vendor)!;
      expect(cat.source).toBe("vendor");
      expect(cat.availability).toBe("unknown");
      expect(cat.probing).toBeUndefined();
      expect(cat.models[0]?.id).toBe(`${vendor}-live-v1`);
      expect(probes2.get(vendor) ?? 0).toBe(0);
    }

    // First ensureUsable after restart still runs a live probe instead of trusting a persisted snapshot as "available".
    expect(await second.ensureUsable("agy")).toBe("available");
    expect(probes2.get("agy")).toBe(1);
    expect(second.availability("agy")).toBe("available");
    expect(await second.ensureUsable("codex")).toBe("signed_out");
    expect(probes2.get("codex")).toBe(1);
    expect(second.availability("codex")).toBe("signed_out");
    const afterExpiredProbe = JSON.parse(readFileSync(cacheFile, "utf8")) as { vendors: Record<string, unknown> };
    expect(afterExpiredProbe.vendors.codex).toBeUndefined();
  });

  it("drops persisted entries immediately on startup when uninstalled or inputs fingerprint changes, and evicts on runtime invalidation or sign-out", async () => {
    const dir = makeTempDir("hub-model-cache-inv-");
    const cacheFile = join(dir, "model-catalog-cache.json");
    let now = 20_000_000;
    let agyFp = "agy-account-a";
    let claudeInstalled = true;
    let codexFp = "codex-v1";

    const first = createModelCatalogs({
      cacheFile,
      now: () => now,
      sources: {
        agy: {
          installed: () => true,
          fingerprint: () => ({ inputs: agyFp, probeState: "" }),
          query: async () => "gemini-4-carbon",
          parse: (raw) => liveCatalog("agy", String(raw), "Gemini 4 Carbon"),
        },
        claude: {
          installed: () => claudeInstalled,
          fingerprint: () => ({ inputs: "claude-v1", probeState: "" }),
          query: async () => "claude-opus-5-5",
          parse: (raw) => liveCatalog("claude", String(raw), "Claude Opus 5.5"),
        },
        codex: {
          installed: () => true,
          fingerprint: () => ({ inputs: codexFp, probeState: "" }),
          query: async () => "gpt-6.2-sol",
          parse: (raw) => liveCatalog("codex", String(raw), "GPT-6.2 Sol"),
        },
      },
    });
    await first.list();
    await first.close();

    // Before restart: agy switched accounts (inputs changed), claude uninstalled, codex unchanged.
    agyFp = "agy-account-b";
    claudeInstalled = false;

    const codexGate = deferred<string>();
    const agyQuery = vi.fn(async () => "gemini-4-hydrogen");
    const claudeQuery = vi.fn(async () => "claude-opus-5-5");
    const codexQuery = vi.fn(async () => codexGate.promise);

    const second = createModelCatalogs({
      cacheFile,
      now: () => now,
      sources: {
        agy: {
          installed: () => true,
          fingerprint: () => ({ inputs: agyFp, probeState: "" }),
          query: agyQuery,
          parse: (raw) => liveCatalog("agy", String(raw), "Gemini 4 Hydrogen"),
        },
        claude: {
          installed: () => claudeInstalled,
          fingerprint: () => ({ inputs: "claude-v1", probeState: "" }),
          query: claudeQuery,
          parse: (raw) => liveCatalog("claude", String(raw), "Claude Opus 5.5"),
        },
        codex: {
          installed: () => true,
          fingerprint: () => ({ inputs: codexFp, probeState: "" }),
          query: codexQuery,
          parse: (raw) => liveCatalog("codex", String(raw), "GPT-6.3 Sol"),
        },
      },
    });
    onTestFinished(() => second.close());

    // Invalidated entries are discarded on startup; valid codex stays warm.
    expect(second.current("agy")).toBeNull();
    expect(second.current("claude")).toBeNull();
    expect(second.current("codex")?.models[0]?.id).toBe("gpt-6.2-sol");

    const onDiskAfterBoot = JSON.parse(readFileSync(cacheFile, "utf8")) as { vendors: Record<string, unknown> };
    expect(Object.keys(onDiskAfterBoot.vendors)).toEqual(["codex"]);

    // Runtime fingerprint change invalidates codex immediately after cooldown and purges disk entry before re-probe completes.
    codexFp = "codex-v2";
    now += MODEL_CATALOG_FINGERPRINT_COOLDOWN_MS;
    const pending = await second.list({ vendor: "codex", waitMs: 0 });
    expect(pending[0]?.probing).toBe(true);
    expect(second.current("codex")).toBeNull();
    const onDiskWhileProbing = JSON.parse(readFileSync(cacheFile, "utf8")) as { vendors: Record<string, unknown> };
    expect(onDiskWhileProbing.vendors.codex).toBeUndefined();

    codexGate.resolve("gpt-6.3-sol");
    const listed = await second.list({ vendor: "codex" });
    expect(listed[0]?.models[0]?.id).toBe("gpt-6.3-sol");
    expect(codexQuery).toHaveBeenCalledTimes(1);
    const onDiskAfterReprobe = JSON.parse(readFileSync(cacheFile, "utf8")) as { vendors: Record<string, { inputs?: string }> };
    expect(onDiskAfterReprobe.vendors.codex?.inputs).toBe("codex-v2");

    // Reporting signed_out removes persisted entry so next restart will not show stale account models.
    second.report("codex", "signed_out");
    const afterSignOut = JSON.parse(readFileSync(cacheFile, "utf8")) as { vendors: Record<string, unknown> };
    expect(afterSignOut.vendors.codex).toBeUndefined();
    expect(claudeQuery).not.toHaveBeenCalled();
  });

  it("never persists degraded catalogs, ignores expired or corrupt files, and enforces MODEL_CATALOG_CACHE_MAX_BYTES", async () => {
    const dir = makeTempDir("hub-model-cache-bounds-");
    const cacheFile = join(dir, "model-catalog-cache.json");
    let now = 50_000_000;

    const degradedRun = createModelCatalogs({
      cacheFile,
      now: () => now,
      sources: {
        codex: {
          installed: () => true,
          fingerprint: () => ({ inputs: "codex-v1", probeState: "" }),
          isDegraded: () => true,
          query: async () => "gpt-degraded",
          parse: (raw) => liveCatalog("codex", String(raw), "Degraded"),
        },
      },
    });
    await degradedRun.list({ vendor: "codex" });
    await degradedRun.close();
    expect(loadPersistedModelCatalogs(cacheFile, now).entries).toEqual({});

    // Schema mismatch and corrupt JSON are safely ignored.
    writeFileSync(cacheFile, "{not-valid-json");
    expect(loadPersistedModelCatalogs(cacheFile, now)).toEqual({ entries: {}, dirty: true });
    writeFileSync(cacheFile, JSON.stringify({ version: 999, vendors: {} }));
    expect(loadPersistedModelCatalogs(cacheFile, now)).toEqual({ entries: {}, dirty: true });

    // Expired entry (> MODEL_CATALOG_CACHE_MAX_AGE_MS) is dropped.
    savePersistedModelCatalogs(cacheFile, {
      agy: { probedAt: now, inputs: "fp-1", probeState: "", catalog: liveCatalog("agy", "gemini-4-carbon", "Gemini 4 Carbon") },
    });
    expect(loadPersistedModelCatalogs(cacheFile, now + MODEL_CATALOG_CACHE_MAX_AGE_MS + 1).entries).toEqual({});

    // Oversized payload is bounded by evicting oldest vendor entries so file size never exceeds MODEL_CATALOG_CACHE_MAX_BYTES.
    const hugeInputs = "x".repeat(Math.floor(MODEL_CATALOG_CACHE_MAX_BYTES / 2));
    savePersistedModelCatalogs(cacheFile, {
      agy: { probedAt: 100, inputs: hugeInputs, probeState: "", catalog: liveCatalog("agy", "gemini-4-carbon", "Gemini 4 Carbon") },
      claude: { probedAt: 200, inputs: hugeInputs, probeState: "", catalog: liveCatalog("claude", "claude-opus-5-5", "Claude Opus 5.5") },
      codex: { probedAt: 300, inputs: hugeInputs, probeState: "", catalog: liveCatalog("codex", "gpt-6.2-sol", "GPT-6.2 Sol") },
    });
    expect(statSync(cacheFile).size).toBeLessThanOrEqual(MODEL_CATALOG_CACHE_MAX_BYTES);
    const bounded = loadPersistedModelCatalogs(cacheFile, 300).entries;
    expect(bounded.codex).toBeDefined();
    expect(bounded.agy).toBeUndefined();
  });
});

describe("non-blocking catalog probing and models.updated push", () => {
  it("does not let one slow vendor block fast vendors in list({ waitMs }) and emits onChange once the slow probe settles", async () => {
    const slowGate = deferred<string>();
    const fastStarted = vi.fn();
    const slowStarted = vi.fn();
    const changed: AgentVendor[] = [];

    const catalogs = createModelCatalogs({
      sources: {
        claude: {
          installed: () => true,
          fingerprint: () => ({ inputs: "claude-v1", probeState: "" }),
          query: async () => {
            fastStarted();
            return "claude-opus-5-5";
          },
          parse: (raw) => liveCatalog("claude", String(raw), "Claude Opus 5.5"),
        },
        agy: {
          installed: () => true,
          fingerprint: () => ({ inputs: "agy-v1", probeState: "" }),
          query: async () => {
            slowStarted();
            return slowGate.promise;
          },
          parse: (raw) => liveCatalog("agy", String(raw), "Gemini 4 Carbon"),
        },
      },
    });
    onTestFinished(() => catalogs.close());
    const off = catalogs.onChange((vendor) => changed.push(vendor));
    onTestFinished(off);

    const first = await catalogs.list({ waitMs: 25 });
    const claude1 = first.find((c) => c.vendor === "claude")!;
    const agy1 = first.find((c) => c.vendor === "agy")!;
    expect(claude1.source).toBe("vendor");
    expect(claude1.probing).toBeUndefined();
    expect(agy1.source).toBe("bundled");
    expect(agy1.probing).toBe(true);
    expect(fastStarted).toHaveBeenCalledTimes(1);
    expect(slowStarted).toHaveBeenCalledTimes(1);

    // Subsequent poll while slow probe is already inflight returns immediately with probing: true and does not spawn duplicate probes.
    const second = await catalogs.list({ waitMs: 25 });
    expect(second.find((c) => c.vendor === "agy")?.probing).toBe(true);
    expect(slowStarted).toHaveBeenCalledTimes(1);

    // Resolve the slow vendor -> onChange fires with "agy" and probing clears.
    slowGate.resolve("gemini-4-carbon");
    await expect.poll(() => changed.includes("agy")).toBe(true);

    const settled = await catalogs.list({ waitMs: 0 });
    const agySettled = settled.find((c) => c.vendor === "agy")!;
    expect(agySettled.source).toBe("vendor");
    expect(agySettled.probing).toBeUndefined();
    expect(agySettled.models[0]?.id).toBe("gemini-4-carbon");
  });

  it("GET /api/models returns fast vendors immediately while slow vendor probes, then broadcasts models.updated over WebSocket", async () => {
    const dir = makeTempDir("hub-models-ws-");
    const slowGate = deferred<string>();
    const models = createModelCatalogs({
      sources: {
        claude: {
          installed: () => true,
          fingerprint: () => ({ inputs: "claude-v1", probeState: "" }),
          query: async () => "claude-opus-5-5",
          parse: (raw) => liveCatalog("claude", String(raw), "Claude Opus 5.5"),
        },
        agy: {
          installed: () => true,
          fingerprint: () => ({ inputs: "agy-v1", probeState: "" }),
          query: async () => slowGate.promise,
          parse: (raw) => liveCatalog("agy", String(raw), "Gemini 4 Hydrogen"),
        },
      },
    });
    onTestFinished(() => models.close());

    const token = "test-models-ws-token-1234";
    const host = "127.0.0.1:4000";
    const origin = `http://${host}`;
    const app = createUiServer({
      ledger: new FakeLedger().asLedger(),
      token,
      port: 4000,
      uploadsDir: join(dir, "uploads"),
      sentFilesDir: join(dir, "sent"),
      staticDir: join(dir, "static"),
      models,
    });
    await app.ready();
    onTestFinished(() => app.close());
    const auth = await app.inject({ method: "POST", url: API_PATHS.auth, headers: { host, origin }, payload: { token } });
    const cookie = (auth.headers["set-cookie"] as string).split(";")[0]!;

    const frames: Array<{ type?: string }> = [];
    const ws = await app.injectWS(
      `${API_PATHS.ws}?since=0`,
      { headers: { host, origin, cookie } },
      {
        onInit: (socket) => {
          socket.on("message", (data: unknown) => {
            try {
              frames.push(JSON.parse(String(data)) as { type?: string });
            } catch {
            }
          });
        },
      },
    );
    onTestFinished(() => ws.terminate());

    const res1 = await app.inject({ method: "GET", url: API_PATHS.models, headers: { host, cookie } });
    expect(res1.statusCode).toBe(200);
    const body1 = res1.json<ModelsResponse>();
    expect(body1.catalogs.find((c) => c.vendor === "claude")?.source).toBe("vendor");
    expect(body1.catalogs.find((c) => c.vendor === "agy")?.probing).toBe(true);

    frames.length = 0;
    slowGate.resolve("gemini-4-hydrogen");
    await expect.poll(() => frames.some((f) => f.type === "models.updated")).toBe(true);

    const res2 = await app.inject({ method: "GET", url: API_PATHS.models, headers: { host, cookie } });
    const body2 = res2.json<ModelsResponse>();
    const agy2 = body2.catalogs.find((c) => c.vendor === "agy")!;
    expect(agy2.source).toBe("vendor");
    expect(agy2.probing).toBeUndefined();
    expect(agy2.models[0]?.id).toBe("gemini-4-hydrogen");
  });
});
