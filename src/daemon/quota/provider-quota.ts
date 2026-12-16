import {
  FETCHED_QUOTA_TIMEOUT_MS,
  PROBE_SHUTDOWN_DRAIN_MS,
  QUOTA_FRESH_TTL_MS,
  QUOTA_REFRESH_MIN_INTERVAL_MS,
  VENDOR_LIST,
  type AgentVendor,
  type QuotaRefreshOutcome,
  type QuotaResponse,
  type VendorQuotaStatus,
} from "../../shared/index.ts";
import { VENDOR_DAEMONS } from "../../vendors/daemon-registry.ts";
import type { VendorRuntimeResolver } from "../provider-manager/runtime-resolver.ts";
import { queryFetchedQuota } from "./fetched-quota.ts";
import { isResetWindow, type BucketUsage } from "./usage-evidence.ts";
import { projectUsage, type ProbeReading } from "./usage-projection.ts";

export interface ProviderQuotaSnapshot {
  readonly response: QuotaResponse;
  readonly probedAt: Partial<Record<AgentVendor, number>>;
}

export interface ProviderQuotaOptions {
  /** Session evidence and active limits, read on every projection and never stored here. */
  readonly evidence?: (vendor: AgentVendor, at: number) => readonly BucketUsage[];
  readonly onFetched?: (vendor: AgentVendor, response: QuotaResponse, probedAt: number) => void;
  readonly onBeforeRefresh?: (vendor: AgentVendor | undefined, signal: AbortSignal) => Promise<void> | void;
  readonly now?: () => number;
}

export interface ProviderQuota {
  /** Postcondition: drops the vendor's probe reading and attempt, and aborts its running probe. */
  clearVendor(vendor: AgentVendor): void;
  /** What Usage displays: probe readings combined with the session evidence at this moment. */
  snapshot(): QuotaResponse;
  requestRefresh(options?: { readonly vendor?: AgentVendor; readonly force?: boolean }): Promise<void>;
  /**
   * Postcondition: requests a refresh of options.vendor (otherwise every quota vendor), forced when options.refresh is true, waits for it at most options.timeoutMs, and returns the raw probe readings, without session evidence, and probe start times current at that moment.
   */
  getSnapshot(options?: { readonly vendor?: AgentVendor; readonly refresh?: boolean; readonly timeoutMs?: number }): Promise<ProviderQuotaSnapshot>;
  /**
   * Postcondition: prevents new quota probes, aborts all in-flight and superseded vendor quota probes, and resolves only after every underlying child process has exited.
   */
  close(): Promise<void>;
}

type QuotaQuery = (signal: AbortSignal) => Promise<QuotaResponse | null>;

interface Probe {
  readonly abort: AbortController;
  readonly done: Promise<void>;
}

interface VendorCollector {
  readonly vendor: AgentVendor;
  readonly query: QuotaQuery;
  reading: ProbeReading | null;
  lastAttempt: { readonly at: number; readonly outcome: QuotaRefreshOutcome } | null;
  checking: number;
  current: Probe | null;
}

function invalidate(c: VendorCollector) {
  c.current?.abort.abort();
  c.current = null;
  c.reading = null;
  c.lastAttempt = null;
}

function unresetGroups(groups: QuotaResponse["groups"], at: number): QuotaResponse["groups"] {
  return groups.flatMap((group) => {
    const entries = Object.entries(group.windows).filter(([, w]) => !isResetWindow(w, at));
    return entries.length > 0 ? [{ ...group, windows: Object.fromEntries(entries) }] : [];
  });
}

function vendorQuery(runtime: VendorRuntimeResolver, vendor: AgentVendor): QuotaQuery | null {
  const { queryQuota } = VENDOR_DAEMONS[vendor];
  const fetched = VENDOR_LIST.find((v) => v.id === vendor)?.quota?.fetched;
  if (queryQuota === undefined && fetched === undefined) return null;
  return async (signal) => {
    const path = runtime.locateBinary(vendor);
    if (path === null) throw new Error(`${vendor} is not installed`);
    const options = { path, cwd: runtime.userHome, env: runtime.resolveVendorEnv(vendor), signal, timeoutMs: FETCHED_QUOTA_TIMEOUT_MS };
    return queryQuota ? queryQuota(options) : queryFetchedQuota({ ...options, vendor, spec: fetched! });
  };
}

async function drainPromises(tasks: ReadonlySet<Promise<unknown>>): Promise<void> {
  if (tasks.size === 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.allSettled([...tasks]),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, PROBE_SHUTDOWN_DRAIN_MS);
      timer.unref();
    }),
  ]);
  clearTimeout(timer);
}

async function drain(probes: ReadonlySet<Probe>): Promise<void> {
  for (const probe of probes) probe.abort.abort();
  if (probes.size === 0) return;
  await drainPromises(new Set([...probes].map((probe) => probe.done)));
}

export function createProviderQuota(runtime: VendorRuntimeResolver, options?: ProviderQuotaOptions): ProviderQuota {
  const now = options?.now ?? Date.now;
  const collectors = new Map<AgentVendor, VendorCollector>(VENDOR_LIST.flatMap(({ id, quota }) => {
    const query = quota === undefined ? null : vendorQuery(runtime, id);
    return query === null ? [] : [[id, { vendor: id, query, reading: null, lastAttempt: null, checking: 0, current: null }] as const];
  }));
  const running = new Set<Probe>();
  const beforeRefreshTasks = new Set<Promise<void>>();
  const closeController = new AbortController();
  let closed = false;

  const project = (c: VendorCollector, at: number) => projectUsage(c.vendor, c.reading, options?.evidence?.(c.vendor, at) ?? [], at);

  const runBeforeRefresh = async (vendor: AgentVendor | undefined): Promise<void> => {
    if (closed || closeController.signal.aborted || options?.onBeforeRefresh === undefined) return;
    const task = Promise.resolve()
      .then(() => options.onBeforeRefresh!(vendor, closeController.signal))
      .catch(() => undefined);
    beforeRefreshTasks.add(task);
    try {
      await task;
    } finally {
      beforeRefreshTasks.delete(task);
    }
  };

  const settle = (c: VendorCollector, probe: Probe, startedAt: number, outcome: QuotaRefreshOutcome, groups?: QuotaResponse["groups"]): boolean => {
    if (closed || c.current !== probe) return false;
    c.current = null;
    c.lastAttempt = { at: startedAt, outcome };
    c.reading = groups ? { groups, startedAt, settledAt: now() } : null;
    if (groups) options?.onFetched?.(c.vendor, { groups }, startedAt);
    return true;
  };

  const start = (c: VendorCollector, followUp = true): Promise<void> => {
    c.current?.abort.abort();
    const startedAt = now();
    const abort = new AbortController();
    let resolveDone!: () => void;
    const probe: Probe = { abort, done: new Promise<void>((resolve) => { resolveDone = resolve; }) };
    c.current = probe;
    running.add(probe);
    void c.query(abort.signal).then(
      async (value) => {
        const groups = value === null ? [] : unresetGroups(value.groups, now());
        if (groups.length === 0) settle(c, probe, startedAt, "unavailable");
        // Session evidence that arrived during the probe can void all of it, so one later probe replaces it.
        else if (settle(c, probe, startedAt, "ok", groups) && followUp && project(c, now()).groups.length === 0) await start(c, false);
      },
      () => void settle(c, probe, startedAt, "failed"),
    ).finally(() => {
      running.delete(probe);
      resolveDone();
    });
    return probe.done;
  };

  const refreshOne = (c: VendorCollector, force: boolean): Promise<void> => {
    if (closed || runtime.locateBinary(c.vendor) === null) return Promise.resolve();
    if (!force && c.current !== null) return c.current.done;
    if (!force && project(c, now()).probeCurrent) return Promise.resolve();
    if (!force && c.lastAttempt && c.lastAttempt.outcome !== "ok" && now() - c.lastAttempt.at < QUOTA_REFRESH_MIN_INTERVAL_MS) return Promise.resolve();
    return start(c);
  };

  const selected = (vendor: AgentVendor | undefined): VendorCollector[] => {
    if (vendor === undefined) return [...collectors.values()];
    const c = collectors.get(vendor);
    return c === undefined ? [] : [c];
  };

  const snapshot = (): QuotaResponse => {
    const at = now();
    const groups: QuotaResponse["groups"] = [];
    const vendors: VendorQuotaStatus[] = [];
    for (const c of closed ? [] : collectors.values()) {
      if (runtime.locateBinary(c.vendor) === null) continue;
      const projected = project(c, at);
      groups.push(...projected.groups);
      vendors.push({
        vendor: c.vendor,
        fetchedAt: projected.fetchedAt,
        refreshing: c.current !== null || c.checking > 0,
        lastAttempt: c.lastAttempt,
      });
    }
    return { groups, vendors, snapshotAt: at };
  };

  return {
    clearVendor(vendor) {
      const c = collectors.get(vendor);
      if (c) invalidate(c);
    },
    snapshot,
    async requestRefresh(opts) {
      if (closed) return;
      const list = selected(opts?.vendor);
      if (options?.onBeforeRefresh !== undefined) {
        for (const c of list) c.checking++;
        await runBeforeRefresh(opts?.vendor);
        for (const c of list) c.checking--;
        if (closed) return;
      }
      await Promise.all(list.map((c) => refreshOne(c, opts?.force === true)));
    },
    async getSnapshot(opts) {
      if (closed) return { response: { groups: [] }, probedAt: {} };
      if (opts?.refresh === true && options?.onBeforeRefresh !== undefined) {
        await runBeforeRefresh(opts.vendor);
        if (closed) return { response: { groups: [] }, probedAt: {} };
      }
      const list = selected(opts?.vendor);
      const refreshed = Promise.all(list.map((c) => refreshOne(c, opts?.refresh === true)));
      const timeoutMs = opts?.timeoutMs;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let onAbort: (() => void) | undefined;
      try {
        if (timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs >= 0) {
          await Promise.race([
            refreshed,
            new Promise<void>((resolve) => {
              if (closeController.signal.aborted) {
                resolve();
                return;
              }
              onAbort = () => resolve();
              closeController.signal.addEventListener("abort", onAbort, { once: true });
              timer = setTimeout(resolve, timeoutMs);
            }),
          ]);
        } else {
          await refreshed;
        }
      } finally {
        clearTimeout(timer);
        if (onAbort !== undefined) closeController.signal.removeEventListener("abort", onAbort);
      }
      const at = now();
      const groups: QuotaResponse["groups"] = [];
      const probedAt: Partial<Record<AgentVendor, number>> = {};
      for (const c of closed ? [] : list) {
        if (c.current !== null || c.reading === null || at - c.reading.settledAt >= QUOTA_FRESH_TTL_MS || runtime.locateBinary(c.vendor) === null) continue;
        const current = unresetGroups(c.reading.groups, at);
        if (current.length === 0) continue;
        groups.push(...current);
        probedAt[c.vendor] = c.reading.startedAt;
      }
      return { response: { groups }, probedAt };
    },
    async close() {
      closed = true;
      closeController.abort();
      for (const c of collectors.values()) c.current = null;
      await Promise.all([drain(running), drainPromises(beforeRefreshTasks)]);
    },
  };
}
