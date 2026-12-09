import { LRUCache } from "lru-cache";
import {
  AGENT_VENDORS,
  MODEL_CATALOG_FINGERPRINT_COOLDOWN_MS,
  MODEL_CATALOG_FRESH_MS,
  MODEL_CATALOG_MAX_PROBE_ATTEMPTS,
  MODEL_CATALOG_RETRY_MS,
  PROBE_SHUTDOWN_DRAIN_MS,
  VENDOR_RECHECK_BUDGET_MS,
  bundledModelCatalog,
  isSelectable,
  type AgentVendor,
  type ModelCatalog,
  type VendorAvailability,
  vendorFailureOf,
} from "../../shared/index.ts";
import { LOG_PREFIX } from "../../shared/names.ts";
import type { CatalogFingerprint } from "../../shared/paths.ts";
import {
  loadPersistedModelCatalogs,
  normalizePersistedCatalog,
  savePersistedModelCatalogs,
  type PersistedVendorCatalogEntry,
} from "./model-catalog-cache.ts";

export const STDERR_TAIL_CHARS = 500;

export function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

export function effortsOf(entry: Record<string, unknown>): string[] | null {
  if (Array.isArray(entry.supportedEffortLevels)) {
    return [...new Set(entry.supportedEffortLevels.filter((e): e is string => typeof e === "string"))];
  }
  return entry.supportsEffort === false ? [] : null;
}

export function parseJsonOutput(stdout: string): { ok: true; value: unknown } | { ok: false } {
  const trimmed = stdout.trim();
  if (trimmed === "") return { ok: false };
  try {
    return { ok: true, value: JSON.parse(trimmed) };
  } catch {
    const lines = trimmed
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        return { ok: true, value: JSON.parse(lines[i]!) };
      } catch {
      }
    }
    return { ok: false };
  }
}

export interface VendorCatalogSource {
  query: (signal: AbortSignal) => Promise<unknown>;
  parse: (raw: unknown) => ModelCatalog | null;
  availabilityOf?: (raw: unknown) => VendorAvailability;
  availabilityOfError?: (error: unknown) => VendorAvailability;
  /** Returns true when the raw probe result is a degraded fallback that must not overwrite a live cache or use the full fresh TTL. */
  isDegraded?: (raw: unknown) => boolean;
  confirm?: (signal: AbortSignal) => Promise<VendorAvailability>;
  installed?: () => boolean;
  fingerprint?: () => CatalogFingerprint;
}

export function defaultAvailabilityOfError(vendor: AgentVendor, error: unknown): VendorAvailability {
  const message = error instanceof Error ? error.message : String(error);
  if (/\bENOENT\b/.test(message)) return "not_installed";
  return vendorFailureOf(message, vendor)?.kind === "auth" ? "signed_out" : "unknown";
}

export interface ModelCatalogsOptions {
  sources: Partial<Record<AgentVendor, VendorCatalogSource>>;
  cacheFile?: string;
  now?: () => number;
  log?: (line: string) => void;
  ensureUsableBudgetMs?: number;
  /** Called whenever a vendor's input fingerprint changes so sibling caches (such as observed quota) can invalidate. */
  onInputsChanged?: (vendor: AgentVendor) => void;
  /** Called whenever only a vendor's probe-state fingerprint changes (such as pi auth.json) so bucket auth caches can clear. */
  onProbeStateChanged?: (vendor: AgentVendor) => void;
}

export interface ModelCatalogs {
  list(options?: { refresh?: boolean | "unusable"; vendor?: AgentVendor; waitMs?: number }): Promise<ModelCatalog[]>;
  current(vendor: AgentVendor): ModelCatalog | null;
  availability(vendor: AgentVendor): VendorAvailability;
  ensureUsable(vendor: AgentVendor): Promise<VendorAvailability>;
  report(vendor: AgentVendor, availability: VendorAvailability): void;
  onChange(listener: (vendor: AgentVendor) => void): () => void;
  close(): Promise<void>;
}

interface VendorCatalogSlot {
  readonly vendor: AgentVendor;
  readonly source: VendorCatalogSource | undefined;
  cached: ModelCatalog | null;
  cachedAt: number;
  degraded: boolean;
  availability: VendorAvailability | null;
  availabilityAt: number;
  failedAt: number | null;
  fingerprint: CatalogFingerprint | null;
  fingerprintSeen: CatalogFingerprint | null;
  fingerprintCheckedAt: number;
  inflight: Promise<void> | null;
}

function fingerprintChanged(previous: CatalogFingerprint | null, current: CatalogFingerprint | null): boolean {
  return previous !== null && (previous.inputs !== current?.inputs || previous.probeState !== current?.probeState);
}

function resetCatalog(slot: VendorCatalogSlot, fingerprint: CatalogFingerprint | null): boolean {
  const hadState = slot.cached !== null || slot.availability !== null;
  slot.cached = null;
  slot.cachedAt = 0;
  slot.degraded = false;
  slot.availability = null;
  slot.availabilityAt = 0;
  slot.failedAt = null;
  slot.fingerprint = fingerprint;
  return hadState;
}

function hydratePersistedSlots(
  cacheFile: string,
  slots: LRUCache<AgentVendor, VendorCatalogSlot>,
  installed: (slot: VendorCatalogSlot) => boolean,
  fingerprintOf: (slot: VendorCatalogSlot, force: boolean) => CatalogFingerprint | null,
  now: number,
  log: (line: string) => void,
): Partial<Record<AgentVendor, PersistedVendorCatalogEntry>> {
  const loaded = loadPersistedModelCatalogs(cacheFile, now, log);
  const persisted: Partial<Record<AgentVendor, PersistedVendorCatalogEntry>> = {};
  let dirty = loaded.dirty;

  for (const vendor of AGENT_VENDORS) {
    const entry = loaded.entries[vendor];
    if (!entry) continue;
    const slot = slots.get(vendor)!;
    if (!slot.source || !installed(slot)) {
      dirty = true;
      continue;
    }
    const currentFp = fingerprintOf(slot, true);
    if (currentFp === null || currentFp.inputs !== entry.inputs) {
      dirty = true;
      continue;
    }
    slot.cached = entry.catalog;
    slot.cachedAt = entry.probedAt;
    slot.degraded = false;
    // Leave availability unset so ensureUsable still probes live status after restart.
    slot.fingerprint = { inputs: entry.inputs, probeState: entry.probeState };
    persisted[vendor] = entry;
  }

  if (dirty) savePersistedModelCatalogs(cacheFile, persisted, log);
  return persisted;
}

async function waitUpTo(promises: readonly Promise<void>[], waitMs: number): Promise<void> {
  if (promises.length === 0 || waitMs <= 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, waitMs);
    timer.unref();
  });
  try {
    await Promise.race([Promise.allSettled(promises), timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

async function probeCatalog(source: VendorCatalogSource, vendor: AgentVendor, signal: AbortSignal) {
  let availability: VendorAvailability;
  let catalog: ModelCatalog | null = null;
  let degraded = false;
  let reason: string | null = null;
  try {
    const raw = await source.query(signal);
    availability = source.availabilityOf?.(raw) ?? "available";
    degraded = source.isDegraded?.(raw) === true;
    catalog = source.parse(raw);
    if (catalog === null) reason = "回的名单是空的或者认不出";
  } catch (error) {
    reason = error instanceof Error ? error.message : String(error);
    availability = source.availabilityOfError?.(error) ?? defaultAvailabilityOfError(vendor, error);
  }
  if (availability === "unknown" && source.confirm && !signal.aborted) {
    availability = await source.confirm(signal).catch((): VendorAvailability => "unknown");
  }
  return { catalog, availability, degraded, reason };
}

export function createModelCatalogs(options: ModelCatalogsOptions): ModelCatalogs {
  const now = options.now ?? Date.now;
  const log = options.log ?? (() => {});
  const cacheFile = options.cacheFile?.trim() ? options.cacheFile.trim() : undefined;
  const ensureUsableBudgetMs = options.ensureUsableBudgetMs ?? VENDOR_RECHECK_BUDGET_MS;
  let closed = false;
  const controller = new AbortController();
  const listeners = new Set<(vendor: AgentVendor) => void>();

  const slots = new LRUCache<AgentVendor, VendorCatalogSlot>({ max: AGENT_VENDORS.length });
  for (const vendor of AGENT_VENDORS) {
    slots.set(vendor, {
      vendor,
      source: options.sources[vendor],
      cached: null,
      cachedAt: 0,
      degraded: false,
      availability: null,
      availabilityAt: 0,
      failedAt: null,
      fingerprint: null,
      fingerprintSeen: null,
      fingerprintCheckedAt: 0,
      inflight: null,
    });
  }
  const slotOf = (vendor: AgentVendor): VendorCatalogSlot => slots.get(vendor)!;

  const installed = (slot: VendorCatalogSlot) => slot.source?.installed?.() ?? true;
  const fingerprintOf = (slot: VendorCatalogSlot, force: boolean): CatalogFingerprint | null => {
    const compute = slot.source?.fingerprint;
    if (!compute) return null;
    if (force || slot.fingerprintSeen === null || now() - slot.fingerprintCheckedAt >= MODEL_CATALOG_FINGERPRINT_COOLDOWN_MS) {
      slot.fingerprintSeen = compute();
      slot.fingerprintCheckedAt = now();
    }
    return slot.fingerprintSeen;
  };
  const persisted: Partial<Record<AgentVendor, PersistedVendorCatalogEntry>> = cacheFile
    ? hydratePersistedSlots(cacheFile, slots, installed, fingerprintOf, now(), log)
    : {};

  const emitChange = (vendor: AgentVendor): void => {
    if (closed || listeners.size === 0) return;
    for (const listener of listeners) {
      try {
        listener(vendor);
      } catch {
      }
    }
  };
  const persistVendor = (vendor: AgentVendor, entry: PersistedVendorCatalogEntry): void => {
    if (!cacheFile || closed) return;
    persisted[vendor] = entry;
    savePersistedModelCatalogs(cacheFile, persisted, log);
  };
  const evictPersisted = (vendor: AgentVendor): void => {
    if (!cacheFile || persisted[vendor] === undefined) return;
    delete persisted[vendor];
    if (!closed) savePersistedModelCatalogs(cacheFile, persisted, log);
  };
  const clearSlot = (slot: VendorCatalogSlot, fingerprint: CatalogFingerprint | null): void => {
    const hadState = resetCatalog(slot, fingerprint);
    evictPersisted(slot.vendor);
    if (hadState) emitChange(slot.vendor);
  };
  const checkFingerprintChanged = (slot: VendorCatalogSlot, next: CatalogFingerprint | null): boolean => {
    if (!fingerprintChanged(slot.fingerprint, next)) return false;
    // Preserve live cached catalogs when only probeState changes so a degraded re-probe cannot overwrite them.
    if (slot.fingerprint !== null && slot.fingerprint.inputs !== next?.inputs) {
      clearSlot(slot, next);
      if (!closed) options.onInputsChanged?.(slot.vendor);
    } else if (slot.fingerprint !== null && slot.fingerprint.probeState !== next?.probeState) {
      slot.fingerprint = next;
      if (!closed) options.onProbeStateChanged?.(slot.vendor);
    }
    return true;
  };
  const invalidateOnChange = (slot: VendorCatalogSlot): boolean => {
    if (slot.fingerprint === null) return false;
    return checkFingerprintChanged(slot, fingerprintOf(slot, false));
  };

  const ask = (slot: VendorCatalogSlot): Promise<void> => {
    const source = slot.source;
    if (!source) return Promise.resolve();
    slot.inflight ??= (async () => {
      for (let attempt = 0; attempt < MODEL_CATALOG_MAX_PROBE_ATTEMPTS; attempt++) {
        if (closed || !installed(slot)) return;
        const before = fingerprintOf(slot, true);
        checkFingerprintChanged(slot, before);
        const { catalog, availability, degraded, reason } = await probeCatalog(source, slot.vendor, controller.signal);
        if (closed) return;
        const after = fingerprintOf(slot, true);
        // Some CLIs rewrite catalog or account state during discovery itself.
        if (before?.inputs !== after?.inputs) {
          clearSlot(slot, after);
          options.onInputsChanged?.(slot.vendor);
          continue;
        }
        const at = now();
        if (catalog !== null && (!degraded || slot.cached === null || slot.degraded)) {
          slot.cached = catalog;
          slot.cachedAt = at;
          slot.degraded = degraded;
        }
        slot.failedAt = catalog === null || degraded ? at : null;
        slot.fingerprint = after;
        slot.availability = availability;
        slot.availabilityAt = at;
        if (catalog !== null && !degraded && catalog.source === "vendor" && after !== null && availability !== "not_installed" && availability !== "signed_out") {
          const clean = normalizePersistedCatalog(catalog);
          if (clean !== null) {
            persistVendor(slot.vendor, { probedAt: at, inputs: after.inputs, probeState: after.probeState, catalog: clean });
          }
        } else if (availability === "not_installed" || availability === "signed_out") {
          evictPersisted(slot.vendor);
        }
        if (reason !== null) log(`${LOG_PREFIX} 没问到 ${slot.vendor} 的模型名单（${reason}）`);
        return;
      }
      slot.failedAt = now();
    })().finally(() => {
      slot.inflight = null;
      emitChange(slot.vendor);
    });
    return slot.inflight;
  };

  const availabilityOf = (slot: VendorCatalogSlot): VendorAvailability => {
    if (!slot.source) return "unknown";
    if (!installed(slot)) return "not_installed";
    return slot.availability ?? "unknown";
  };
  const retryDue = (slot: VendorCatalogSlot) => slot.failedAt === null || now() - slot.failedAt >= MODEL_CATALOG_RETRY_MS;
  const result = (slot: VendorCatalogSlot): ModelCatalog => {
    const base: ModelCatalog = { ...(slot.cached ?? bundledModelCatalog(slot.vendor)), availability: availabilityOf(slot) };
    return slot.inflight !== null ? { ...base, probing: true } : base;
  };

  const prepareSlot = (slot: VendorCatalogSlot, refresh: boolean | "unusable"): { probe: Promise<void> | null; startedNew: boolean } => {
    if (!slot.source || closed) return { probe: null, startedNew: false };
    if (!installed(slot)) {
      clearSlot(slot, null);
      return { probe: null, startedNew: false };
    }
    const changed = refresh !== true && invalidateOnChange(slot);
    const usable = slot.availability === null || isSelectable(slot.availability);
    const wasInflight = slot.inflight !== null;
    if (refresh === true || changed || (refresh === "unusable" && !usable)) {
      return { probe: ask(slot), startedNew: !wasInflight };
    }
    if (slot.cached === null) {
      if (slot.inflight || retryDue(slot)) return { probe: ask(slot), startedNew: !wasInflight };
      return { probe: null, startedNew: false };
    }
    if (!slot.inflight && retryDue(slot) && (
      slot.failedAt !== null || now() - slot.cachedAt >= MODEL_CATALOG_FRESH_MS || (!usable && now() - slot.availabilityAt >= MODEL_CATALOG_RETRY_MS)
    )) {
      void ask(slot).catch((error: unknown) => log(`${LOG_PREFIX} ${slot.vendor}: ${String(error)}`));
    }
    return { probe: null, startedNew: false };
  };

  return {
    async list(opts = {}) {
      const refresh = opts.refresh ?? false;
      const vendors = opts.vendor !== undefined ? [opts.vendor] : AGENT_VENDORS;
      if (opts.waitMs === undefined) {
        return Promise.all(vendors.map(async (vendor) => {
          const slot = slotOf(vendor);
          const { probe } = prepareSlot(slot, refresh);
          if (probe !== null) await probe;
          return result(slot);
        }));
      }
      const prepared = vendors.map((vendor) => {
        const slot = slotOf(vendor);
        return { slot, ...prepareSlot(slot, refresh) };
      });
      // Wait up to waitMs only for probes freshly started by this request; already-inflight slow probes return immediately with probing: true.
      const toWait = prepared.filter((p) => p.probe !== null && p.startedNew).map((p) => p.probe!);
      await waitUpTo(toWait, opts.waitMs);
      return prepared.map((p) => result(p.slot));
    },
    current(vendor) {
      const slot = slotOf(vendor);
      return slot.cached === null ? null : result(slot);
    },
    availability(vendor) {
      return availabilityOf(slotOf(vendor));
    },
    async ensureUsable(vendor) {
      const slot = slotOf(vendor);
      const unasked = slot.availability === null;
      if (slot.source && !closed && installed(slot) && (
        invalidateOnChange(slot) || unasked || !isSelectable(availabilityOf(slot))
      )) {
        await waitUpTo([ask(slot)], ensureUsableBudgetMs);
      }
      return availabilityOf(slot);
    },
    report(vendor, availability) {
      const slot = slotOf(vendor);
      if (availability === "not_installed" || availability === "signed_out") {
        evictPersisted(vendor);
      }
      if (slot.availability === availability) return;
      slot.availability = availability;
      slot.availabilityAt = now();
      emitChange(vendor);
    },
    onChange(listener) {
      if (closed) return () => {};
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async close() {
      closed = true;
      listeners.clear();
      controller.abort();
      const pending = [...slots.values()].map((s) => s.inflight).filter((p): p is Promise<void> => p !== null);
      if (pending.length === 0) return;
      await waitUpTo(pending, PROBE_SHUTDOWN_DRAIN_MS);
    },
  };
}
