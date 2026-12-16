// Invariants: every quota-capable vendor in VENDOR_LIST goes through one collector with the same rules; a probe that
// answers nothing or fails never replaces the last good reading, and lastAttempt tells readers whether to show it; a
// superseded probe's answer is dropped.
import {
  FETCHED_QUOTA_TIMEOUT_MS,
  PROBE_SHUTDOWN_DRAIN_MS,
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
  /**
   * Postcondition: starts no probe; groups holds each vendor's last good unexpired reading, and vendors holds one entry per
   * quota-capable vendor whose CLI is installed, with refreshing true from the requestRefresh call until its probe settles.
   */
  snapshot(): QuotaResponse;
  /**
   * Postcondition: every selected vendor (options.vendor, otherwise all) reports refreshing when this returns its promise,
   * and gets one probe unless one is in flight; force supersedes an in-flight probe. Resolves after every probe this call
   * started or joined has settled.
   */
  requestRefresh(options?: { readonly vendor?: AgentVendor; readonly force?: boolean }): Promise<void>;
  /**
   * Postcondition: refreshes options.vendor (otherwise every quota vendor), forced when options.refresh is true and otherwise only if the last probe started at least QUOTA_REFRESH_MIN_INTERVAL_MS ago, waits for it at most options.timeoutMs, and returns the readings and probe start times current at that moment.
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
  reading: { readonly response: QuotaResponse; readonly fetchedAt: number } | null;
  lastAttempt: { readonly at: number; readonly outcome: QuotaRefreshOutcome } | null;
  lastStartedAt: number | null;
  /** requestRefresh calls still waiting for onBeforeRefresh. */
  preparing: number;
  current: Probe | null;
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
    return query === null ? [] : [[id, { vendor: id, query, reading: null, lastAttempt: null, lastStartedAt: null, preparing: 0, current: null }] as const];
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
    if (response === undefined) return;
    c.reading = { response, fetchedAt: startedAt };
    options?.onFetched?.(c.vendor, response, startedAt);
  };

  const start = (c: VendorCollector): Promise<void> => {
    c.current?.abort.abort();
    const startedAt = now();
    const abort = new AbortController();
    let resolveDone!: () => void;
    const probe: Probe = { abort, done: new Promise<void>((resolve) => { resolveDone = resolve; }) };
    c.current = probe;
    c.lastStartedAt = startedAt;
    running.add(probe);
    void c.query(abort.signal).then(
      (value) => {
        const groups = value === null ? [] : currentReading(value, now());
        // Windows that all reset on the way still prove the vendor reports usage.
        if (groups.length === 0) settle(c, probe, startedAt, value?.groups.length ? "failed" : "unavailable");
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
    return start(c);
  };

  const probedRecently = (c: VendorCollector) =>
    c.current === null && c.lastStartedAt !== null && now() - c.lastStartedAt < QUOTA_REFRESH_MIN_INTERVAL_MS;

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
      const current = c.reading === null ? [] : currentReading(c.reading.response, at);
      groups.push(...current);
      vendors.push({
        vendor: c.vendor,
        fetchedAt: current.length > 0 ? c.reading!.fetchedAt : null,
        refreshing: c.current !== null || c.preparing > 0,
        lastAttempt: c.lastAttempt,
      });
    }
    return { groups, vendors };
  };

  return {
    snapshot: () => snapshotOf(closed ? [] : [...collectors.values()]),
    async requestRefresh(opts) {
      if (closed) return;
      const list = selected(opts?.vendor);
      if (options?.onBeforeRefresh !== undefined) {
        for (const c of list) c.preparing++;
        await runBeforeRefresh(opts?.vendor);
        for (const c of list) c.preparing--;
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
      const due = opts?.refresh === true ? list : list.filter((c) => !probedRecently(c));
      const refreshed = Promise.all(due.map((c) => refreshOne(c, opts?.refresh === true)));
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
        if (status.fetchedAt !== null) probedAt[status.vendor] = status.fetchedAt;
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
