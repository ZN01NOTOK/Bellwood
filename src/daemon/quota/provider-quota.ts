import {
  FETCHED_QUOTA_TIMEOUT_MS,
  PROBE_SHUTDOWN_DRAIN_MS,
  QUOTA_FRESH_TTL_MS,
  QUOTA_REFRESH_MIN_INTERVAL_MS,
  VENDOR_LIST,
  WILDCARD_QUOTA_BUCKET,
  isQuotaExhausted,
  vendorSpec,
  type AgentVendor,
  type QuotaRefreshOutcome,
  type QuotaResponse,
  type RateLimitInfo,
  type VendorQuotaStatus,
} from "../../shared/index.ts";
import { VENDOR_DAEMONS } from "../../vendors/daemon-registry.ts";
import type { VendorRuntimeResolver } from "../provider-manager/runtime-resolver.ts";
import { queryFetchedQuota } from "./fetched-quota.ts";
import { isRateLimitWindowExhausted, isValidRateLimitWindow } from "./persisted-rate-limits.ts";

export interface ProviderQuotaSnapshot {
  readonly response: QuotaResponse;
  readonly probedAt: Partial<Record<AgentVendor, number>>;
}

export interface ProviderQuotaOptions {
  readonly onFetched?: (vendor: AgentVendor, response: QuotaResponse, probedAt: number) => void;
  readonly onBeforeRefresh?: (vendor: AgentVendor | undefined, signal: AbortSignal) => Promise<void> | void;
  readonly now?: () => number;
}

export interface ProviderQuota {
  observe(vendor: AgentVendor, bucket: string, info: RateLimitInfo, at: number): void;
  clearLiveRejection(vendor: AgentVendor, bucket: string): void;
  clearVendor(vendor: AgentVendor): void;
  snapshot(): QuotaResponse;
  requestRefresh(options?: { readonly vendor?: AgentVendor; readonly force?: boolean }): Promise<void>;
  /**
   * Postcondition: requests a refresh of options.vendor (otherwise every quota vendor), forced when options.refresh is true, waits for it at most options.timeoutMs, and returns the readings and probe start times current at that moment.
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
  reading: { readonly response: QuotaResponse; readonly settledAt: number; readonly probedAt: number | null } | null;
  lastAttempt: { readonly at: number; readonly outcome: QuotaRefreshOutcome } | null;
  checking: number;
  current: Probe | null;
}

function freshGroups(c: VendorCollector, at: number): QuotaResponse["groups"] {
  if (!c.reading || at - c.reading.settledAt >= QUOTA_FRESH_TTL_MS) return [];
  return currentReading(c.reading.response, at);
}

function invalidate(c: VendorCollector) {
  c.current?.abort.abort();
  c.current = null;
  c.reading = null;
  c.lastAttempt = null;
}

function liveGroups(c: VendorCollector, bucket: string, info: RateLimitInfo, at: number): QuotaResponse["groups"] {
  const vendor = c.vendor;
  const spec = vendorSpec(vendor).quota!;
  const id = bucket === WILDCARD_QUOTA_BUCKET ? vendor : bucket;
  if (spec.fetched && !spec.fetched.groups.some((group) => group.key === id)) return [];
  const previous = c.reading && currentReading(c.reading.response, at).find((group) => group.id === id);
  const simultaneous = c.reading && at === (c.reading.probedAt ?? c.reading.settledAt);
  const exhausted = isQuotaExhausted(info, at);
  if (simultaneous && previous?.windows.unscoped && !exhausted) return [];
  const fresh = c.reading && at - c.reading.settledAt < QUOTA_FRESH_TTL_MS;
  const windows: QuotaResponse["groups"][number]["windows"] = {};
  for (const key of spec.windows) {
    const w = info.windows?.[key];
    const prior = previous?.windows[key];
    const active = isValidRateLimitWindow(w) && (w.resetsAt <= 0 || w.resetsAt * 1000 > at);
    if (prior?.status === "rejected" && (prior.resetsAt > 0 || fresh) && (!active || simultaneous)) {
      windows[key] = prior;
    } else if (active) {
      windows[key] = isRateLimitWindowExhausted(w) ? { ...w, status: "rejected", utilization: 1 } : w;
    } else if (prior && exhausted && fresh) {
      windows[key] = prior;
    }
  }
  if (exhausted && !Object.values(windows).some((w) => w.status === "rejected")) {
    const keys = spec.windows.filter((key) => windows[key]);
    const key = keys.find((key) => windows[key]?.resetsAt === info.resetsAt)
      ?? (keys.length === 1 ? keys[0]! : "unscoped");
    windows[key] = { utilization: 1, status: "rejected", resetsAt: info.resetsAt ?? windows[key]?.resetsAt ?? 0 };
  }
  if (!Object.keys(windows).length) return [];
  return [{ vendor, id, windows }];
}

function currentReading(response: QuotaResponse, at: number): QuotaResponse["groups"] {
  return response.groups.flatMap((group) => {
    const entries = Object.entries(group.windows).filter(([, w]) => w.resetsAt <= 0 || w.resetsAt * 1000 > at);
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

  const settle = (c: VendorCollector, probe: Probe, startedAt: number, outcome: QuotaRefreshOutcome, response?: QuotaResponse) => {
    if (closed || c.current !== probe) return;
    c.current = null;
    c.lastAttempt = { at: startedAt, outcome };
    c.reading = response ? { response, settledAt: now(), probedAt: startedAt } : null;
    if (response) options?.onFetched?.(c.vendor, response, startedAt);
  };

  const start = (c: VendorCollector): Promise<void> => {
    c.current?.abort.abort();
    const startedAt = now();
    const abort = new AbortController();
    let resolveDone!: () => void;
    const probe: Probe = { abort, done: new Promise<void>((resolve) => { resolveDone = resolve; }) };
    c.current = probe;
    c.reading = null;
    running.add(probe);
    void c.query(abort.signal).then(
      (value) => {
        const groups = value === null ? [] : currentReading(value, now());
        if (groups.length === 0) settle(c, probe, startedAt, "unavailable");
        else settle(c, probe, startedAt, "ok", { groups });
      },
      () => settle(c, probe, startedAt, "failed"),
    ).finally(() => {
      running.delete(probe);
      resolveDone();
    });
    return probe.done;
  };

  const refreshOne = (c: VendorCollector, force: boolean): Promise<void> => {
    if (closed || runtime.locateBinary(c.vendor) === null) return Promise.resolve();
    if (!force && c.current !== null) return c.current.done;
    if (!force && freshGroups(c, now()).length) return Promise.resolve();
    if (!force && c.lastAttempt && c.lastAttempt.outcome !== "ok" && now() - c.lastAttempt.at < QUOTA_REFRESH_MIN_INTERVAL_MS) return Promise.resolve();
    return start(c);
  };

  const selected = (vendor: AgentVendor | undefined): VendorCollector[] => {
    if (vendor === undefined) return [...collectors.values()];
    const c = collectors.get(vendor);
    return c === undefined ? [] : [c];
  };

  const snapshotOf = (list: readonly VendorCollector[]): QuotaResponse => {
    const at = now();
    const groups: QuotaResponse["groups"] = [];
    const vendors: VendorQuotaStatus[] = [];
    for (const c of list) {
      if (runtime.locateBinary(c.vendor) === null) continue;
      const current = freshGroups(c, at);
      groups.push(...current);
      vendors.push({
        vendor: c.vendor,
        fetchedAt: current.length > 0 ? c.reading!.settledAt : null,
        refreshing: c.current !== null || c.checking > 0,
        ...(c.checking && current.length ? { checkingCredentials: true } : {}),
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
    observe(vendor, bucket, info, at) {
      const c = collectors.get(vendor);
      if (!c || closed || (c.reading && (c.reading.probedAt ?? c.reading.settledAt) > at)) return;
      const groups = liveGroups(c, bucket, info, at);
      if (!groups.length) return;
      invalidate(c);
      c.reading = { response: { groups }, settledAt: at, probedAt: null };
      c.lastAttempt = { at, outcome: "ok" };
    },
    clearLiveRejection(vendor, bucket) {
      const c = collectors.get(vendor);
      if (closed || c?.reading?.probedAt !== null) return;
      const id = bucket === WILDCARD_QUOTA_BUCKET ? vendor : bucket;
      const group = c.reading.response.groups.find((g) => g.id === id);
      if (group && Object.values(group.windows).some((w) => w.status === "rejected")) invalidate(c);
    },
    snapshot: () => snapshotOf(closed ? [] : [...collectors.values()]),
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
      const response = snapshotOf(closed ? [] : list);
      const probedAt: Partial<Record<AgentVendor, number>> = {};
      for (const status of response.vendors ?? []) {
        // Never reconcile a live event back into the observed store as an independent probe.
        const startedAt = collectors.get(status.vendor)?.reading?.probedAt;
        if (status.fetchedAt !== null && startedAt != null) probedAt[status.vendor] = startedAt;
      }
      return { response: { groups: response.groups }, probedAt };
    },
    async close() {
      closed = true;
      closeController.abort();
      for (const c of collectors.values()) c.current = null;
      await Promise.all([drain(running), drainPromises(beforeRefreshTasks)]);
    },
  };
}
