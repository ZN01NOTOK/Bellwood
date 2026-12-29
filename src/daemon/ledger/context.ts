// The ledger is the only writer of business tables; changes, actions and stop requests are emitted only after commit.
import { hostname } from "node:os";
import type { AnyActionRow, NewAction } from "../../shared/actions.ts";
import type { Change, ChangeType, ComposerCommand, DeviceId } from "../../shared/api.ts";
import { normalizeHealthVendor, type AgentSessionRow, type HealthModule, type SessionId } from "../../shared/domain.ts";
import { checkHubLimit, checkHubLimitAmount, formatHubLimitViolations, type HubLimitId } from "../../shared/hub-limits.ts";
import { LedgerRequestError } from "../../shared/ledger.ts";
import type { LedgerErrorCode, ResolveFolder, StopEvent } from "../../shared/ledger.ts";
import { CHANGE_BUFFER_SIZE } from "../../shared/limits.ts";
import { modelLabel, modelShortLabel, type AgentVendor, type ModelCatalog, type VendorAvailability } from "../../shared/vendors.ts";
import { LOG_PREFIX } from "../../shared/names.ts";
import { enqueueAction } from "../actions/index.ts";
import type { Db } from "../store/index.ts";
import { userVersion } from "../store/migrate.ts";
import { createChangeLog } from "./change-log.ts";
import type { ChangeInput, ChangeLog } from "./change-log.ts";
import { notifyLedgerListeners } from "./notify-listeners.ts";
import { toHealth } from "./rows.ts";
import type { HealthDbRow } from "./rows.ts";
import { composerBaseOf } from "../vendors/index.ts";
import type { ModelCatalogs } from "../driver/model-catalog.ts";
import { kernelReadonlySandboxAvailable } from "../driver/kernel-readonly.ts";
import { osSandboxAvailable } from "../driver/write-scope.ts";
import type { BucketQuotaObservation } from "../quota/observed-quota.ts";
import { checkVendorModelHealth, type ActiveQuotaReader, type VendorModelHealth } from "../quota/vendor-health.ts";

export type { StopEvent };

/** Side effects collected inside a transaction; dropped entirely on rollback. */
export interface Pending {
  outputRows?: number;
  changes: ChangeInput[];
  actions: AnyActionRow[];
  stops: StopEvent[];
  pushed: Map<SessionId, string>;
  after: (() => void)[];
}

// Count only confirmed row changes outside history or message appends covered by the conversation high-water mark.
export function countOutputRows(p: Pending, rows: number) {
  p.outputRows = (p.outputRows ?? 0) + rows;
}

const CHANGE_RANK: Readonly<Record<ChangeType, number>> = {
  "pm.created": 0,
  "pm.updated": 0,
  "pm.removed": 0,
  "project.created": 1,
  "project.updated": 1,
  "conversation.created": 2,
  "conversation.purged": 2,
  "session.created": 3,
  "folders.updated": 4,
  "message.created": 5,
  "message.updated": 5,
  "tool.updated": 5,
  "task_graph.created": 6,
  "task_graph.updated": 6,
  "worker.ended": 6,
  "router.settings.updated": 6,
  "router.capabilities.updated": 6,
  "fallback.updated": 6,
  "handover.threshold.updated": 6,
  "router.item.created": 6,
  "router.item.updated": 6,
  "router.reports.archived_all": 6,
  "router.command.created": 6,
  "router.command.updated": 6,
  "turn.updated": 4,
  "session.status": 7,
  "session.activity": 7,
  "health.updated": 8,
  "trigger.updated": 9,
  "trigger.removed": 9,
};

export const fail = (code: LedgerErrorCode, message: string) => new LedgerRequestError(code, message);

export interface LedgerContext {
  readonly schemaVersion: number;
  beforeCommit?: (p: Pending) => void;
  workerExit?: import("../worker-exit.ts").WorkerExit;
  db: Db;
  now: () => number;
  log: ChangeLog;
  changeListeners: Set<(change: Change) => void>;
  actionListeners: Set<(action: AnyActionRow) => void>;
  stopListeners: Set<(event: StopEvent) => void>;
  /** Run once after each committed write, after its changes, actions, and stops are published. */
  commitListeners: Set<() => void>;
  pushed: Map<SessionId, string>;
  subscribe<T>(listeners: Set<T>, listener: T): () => void;
  write<T>(fn: (p: Pending) => T): T;
  /** The transaction currently inside `write`, so reads can see state staged for commit. */
  activePending(): Pending | null;
  /** In-memory session transitions bypass the transaction and are broadcast immediately. */
  emitChange(input: ChangeInput): void;
  enqueue(p: Pending, action: NewAction): void;
  reportHealthIn(p: Pending, module: HealthModule, error: string | null, vendor?: AgentVendor | null): void;
  modelCatalog(vendor: AgentVendor): ModelCatalog | null;
  vendorAvailability(vendor: AgentVendor): VendorAvailability;
  vendorModelHealth(vendor: AgentVendor, model?: string | null): VendorModelHealth;
  vendorQuotaBlock(vendor: AgentVendor, model?: string | null): BucketQuotaObservation | null;
  modelLabel(vendor: AgentVendor, model: string | null): string;
  modelShortLabel(vendor: AgentVendor, model: string | null): string;
  commandBlockReason(session: Pick<AgentSessionRow, "vendor" | "cwd" | "addDirs">, text: string): string | null;
  osSandboxed(): boolean;
  /** Whether a read-only sandbox with no vendor tool layer behind it can be built (false on Windows without MXC). */
  readonlyKernelSandboxed(): boolean;
  workerPlatform: NodeJS.Platform;
  deviceId: DeviceId;
  deviceName(): string;
  notifyRouterConfigChanged(p: Pending): void;
  /** Monotonic write-transaction generation used to invalidate derived snapshots such as DeviceRouterDigest. */
  writeGeneration(): number;
  committedOutputRows(): number;
}

export interface LedgerFiles {
  pmHomeRoot: string;
  sideChatHomeDir: string;
  personasDir: string | undefined;
  pmMemoryDir?: string;
  roleMemoryDir?: string;
  pmEnvDir?: string;
  roleEnvDir?: string;
  pmMemoryFallbackDir: string;
  worktreesDir: string;
  extraWorktreeRoots?: () => readonly string[];
  launchDir?: string;
  setupLogsDir?: string;
  userHome: string;
  resolveFolder: ResolveFolder;
  writeFile: (file: string, content: string) => void;
}

export interface LedgerContextOptions {
  workerExit?: import("../worker-exit.ts").WorkerExit;
  now?: () => number;
  models?: Pick<ModelCatalogs, "current" | "availability">;
  observedQuota?: ActiveQuotaReader;
  knownCommands?: (session: Pick<AgentSessionRow, "vendor" | "cwd" | "addDirs">) => ComposerCommand[] | null;
  initialSeq?: number;
  changeBufferSize?: number;
  osSandboxed?: () => boolean;
  readonlyKernelSandboxed?: () => boolean;
  workerPlatform?: NodeJS.Platform;
  deviceId?: DeviceId;
  deviceName?: () => string;
  onRouterConfigChanged?: () => void;
}

// Valid UUID fallback for isolated ledger tests that do not load device.json.
const TEST_DEFAULT_DEVICE_ID = "00000000-0000-4000-8000-000000000000" as DeviceId;

export function createLedgerContext(db: Db, options: LedgerContextOptions): LedgerContext {
  const osSandboxed = options.osSandboxed ?? (() => osSandboxAvailable());
  const now = options.now ?? Date.now;
  const log = createChangeLog(options.initialSeq ?? 0, options.changeBufferSize ?? CHANGE_BUFFER_SIZE);
  const changeListeners = new Set<(change: Change) => void>();
  const actionListeners = new Set<(action: AnyActionRow) => void>();
  const stopListeners = new Set<(event: StopEvent) => void>();
  const commitListeners = new Set<() => void>();
  const pushed = new Map<SessionId, string>();
  let generation = 0;
  let outputRows = 0;
  let active: Pending | null = null;

  const subscribe = <T>(listeners: Set<T>, listener: T) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

  const write = <T>(fn: (p: Pending) => T): T => {
    // Notifying inside an outer transaction would publish changes that the outer rollback could undo.
    if (db.inTransaction) throw new Error("ledger write inside an outer transaction");
    const pending: Pending = { changes: [], actions: [], stops: [], pushed: new Map(), after: [] };
    active = pending;
    let result: T;
    try {
      result = db.transaction(() => {
        const value = fn(pending);
        context.beforeCommit?.(pending);
        return value;
      });
    } finally {
      active = null;
    }
    generation++;
    outputRows += pending.outputRows ?? 0;
    for (const after of pending.after) {
      try {
        after();
      } catch (error) {
        console.error(`${LOG_PREFIX} ledger after commit:`, error);
      }
    }
    for (const [id, key] of pending.pushed) pushed.set(id, key);
    pending.changes.sort((a, b) => CHANGE_RANK[a.type] - CHANGE_RANK[b.type]);
    for (const input of pending.changes) notifyLedgerListeners(changeListeners, log.append(input));
    for (const action of pending.actions) notifyLedgerListeners(actionListeners, action);
    for (const stop of pending.stops) notifyLedgerListeners(stopListeners, stop);
    notifyLedgerListeners(commitListeners, undefined);
    return result;
  };

  const emitChange = (input: ChangeInput) => {
    notifyLedgerListeners(changeListeners, log.append(input));
  };

  const enqueue = (p: Pending, action: NewAction) => {
    options.workerExit?.gate.stamp(action);
    const { row, enqueued } = enqueueAction(db, action, now());
    // The upsert returns one row even when the action was already pending.
    countOutputRows(p, 1);
    if (enqueued) p.actions.push(row);
  };

  const reportHealthIn = (p: Pending, module: HealthModule, error: string | null, vendor?: AgentVendor | null) => {
    const scope = normalizeHealthVendor(module, vendor) ?? "";
    const t = now();
    const updated = error === null
      ? db.get<HealthDbRow>(
          `UPDATE health SET consecutive_failures = 0, last_error = NULL, updated_at = ?
           WHERE module = ? AND vendor = ? AND (consecutive_failures != 0 OR last_error IS NOT NULL) RETURNING *`,
          t, module, scope,
        )
      : db.get<HealthDbRow>(
          `INSERT INTO health (module, vendor, consecutive_failures, last_error, updated_at) VALUES (?, ?, 1, ?, ?)
           ON CONFLICT (module, vendor) DO UPDATE SET consecutive_failures = consecutive_failures + 1,
             last_error = excluded.last_error, updated_at = excluded.updated_at RETURNING *`,
          module, scope, error, t,
        );
    if (updated) p.changes.push({ type: "health.updated", data: { health: toHealth(updated) } });
  };

  const modelCatalog = (vendor: AgentVendor) => options.models?.current(vendor) ?? null;
  const vendorAvailability = (vendor: AgentVendor): VendorAvailability => options.models?.availability(vendor) ?? "unknown";
  const vendorHealthDeps = {
    availability: vendorAvailability,
    defaultModelId: (vendor: AgentVendor) => modelCatalog(vendor)?.defaultModelId ?? null,
    observedQuota: options.observedQuota,
    now,
  };
  const vendorModelHealth = (vendor: AgentVendor, model?: string | null): VendorModelHealth =>
    checkVendorModelHealth(vendorHealthDeps, vendor, model);
  const vendorQuotaBlock = (vendor: AgentVendor, model?: string | null): BucketQuotaObservation | null => {
    const health = vendorModelHealth(vendor, model);
    return !health.healthy && (health.reason === "limited" || health.reason === "auth_failed") ? health.quota : null;
  };
  const label = (vendor: AgentVendor, model: string | null) => {
    const catalog = modelCatalog(vendor);
    return catalog === null ? modelLabel(vendor, model) : modelLabel(vendor, model, catalog);
  };
  const shortLabel = (vendor: AgentVendor, model: string | null) => {
    const catalog = modelCatalog(vendor);
    return catalog === null ? modelShortLabel(vendor, model) : modelShortLabel(vendor, model, catalog);
  };
  const commandBlockReason = (session: Pick<AgentSessionRow, "vendor" | "cwd" | "addDirs">, text: string) =>
    composerBaseOf(session.vendor)?.blockReason(text, options.knownCommands?.(session) ?? null) ?? null;
  const context: LedgerContext = {
    schemaVersion: userVersion(db),
    db,
    now,
    log,
    workerExit: options.workerExit,
    changeListeners,
    actionListeners,
    stopListeners,
    commitListeners,
    pushed,
    subscribe,
    write,
    activePending: () => active,
    emitChange,
    enqueue,
    reportHealthIn,
    modelCatalog,
    vendorAvailability,
    vendorModelHealth,
    vendorQuotaBlock,
    modelLabel: label,
    modelShortLabel: shortLabel,
    commandBlockReason,
    osSandboxed,
    readonlyKernelSandboxed:
      options.readonlyKernelSandboxed ??
      (() => osSandboxed() && kernelReadonlySandboxAvailable(options.workerPlatform ?? process.platform, { available: true })),
    workerPlatform: options.workerPlatform ?? process.platform,
    deviceId: options.deviceId ?? TEST_DEFAULT_DEVICE_ID,
    deviceName: options.deviceName ?? (() => hostname()),
    notifyRouterConfigChanged: (p) => {
      if (options.onRouterConfigChanged) p.after.push(options.onRouterConfigChanged);
    },
    writeGeneration: () => generation,
    committedOutputRows: () => outputRows,
  };
  return context;
}

export function assertHubLimit(id: HubLimitId, value: string | readonly unknown[], target?: string): void {
  const violation = checkHubLimit(id, value, target);
  if (violation !== null) throw fail("invalid", formatHubLimitViolations([violation]));
}

export function assertHubLimitAmount(id: HubLimitId, amount: number, code: "invalid" | "conflict" = "invalid"): void {
  const violation = checkHubLimitAmount(id, amount);
  if (violation !== null) throw fail(code, formatHubLimitViolations([violation]));
}
