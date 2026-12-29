// Startup and shutdown order lives only in this file; shutdown unwinds exactly as far as startup got.
import { openWorkerExit, type WorkerExit } from "./worker-exit.ts";
import { prepareResources } from "./ledger/task-graphs/resource-recovery.ts";
import { createReadonlyMcpCatalogService } from "./driver/mcp-annotations.ts";
import { createDaemonProxy, installDaemonProxy } from "./proxy.ts";
import { createHash, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir, hostname } from "node:os";
import { fileURLToPath } from "node:url";
import {
  AGENT_API_CLOSE_MS, AGENT_VENDORS, AUTO_RENEW_TICK_MS, BACKGROUND_WAIT_TICK_MS, DEFAULT_UI_PORT,
  ENV_DB_SHARED_ACCESS, ENV_DEFAULT_MODEL, ENV_GITHUB_CLIENT_ID, ENV_PORT, ENV_RELAY_URL,
  EXECUTOR_STOP_GRACE_MS, HANDOVER_STOP_GRACE_MS,
  LEDGER_SETTLE_ON_SHUTDOWN_MS, LedgerRequestError, MAX_VENDOR_SYNC_PROJECT_FOLDERS,
  MEMORY_AUDIT_TICK_MS, MESH_DEFAULT_RELAY_URL, MESH_GITHUB_CLIENT_ID, PM_AGENDA_REMINDER_TICK_MS,
  PM_ARCHIVE_CLEANUP_INTERVAL_MS, PROBE_SHUTDOWN_DRAIN_MS, PROCESS_LEDGER_SHUTDOWN_WAIT_MS,
  vendorSpec,
  type ActionExecutor, type AgentVendor, type Driver, type Unsubscribe,
} from "../shared/index.ts";
import type { HubPaths } from "../shared/paths.ts";
import { LOG_PREFIX } from "../shared/names.ts";
import { startWorkerRetention } from "./db-retention.ts";
import { createBusySessions, createSelfReload, createStagedWebBuild, handleSelfReloadCall, type SelfReloadController } from "./self-reload.ts";
import { describeBusySessionsForReload } from "./self-reload-busy.ts";
import { startFileCleanup, setupLogPolicy } from "./file-cleanup.ts";
import { createDaemonSessionScope } from "./session-tmp.ts";
import { createHandoverRunner, type HandoverRunner } from "./handover/runner.ts";
import { startWorktreeCleanup, type WorktreeCleanup } from "./worktree-cleanup.ts";
import { createWorktreePlacementResolver } from "./worktree-placement.ts";
import { createSessionProcessReaper, startDaemonResources, type DaemonResourcesHandle } from "./resources/index.ts";
import { workerSetupLogPath } from "../shared/paths.ts";
import { createActionExecutor } from "./actions/index.ts";
import { createProcessLedger, installProcessLedger, type ProcessLedger } from "./process-ledger.ts";
import { createCommandCatalogs, createSessionCapabilitiesResolver, type CommandCatalogs } from "./commands-catalog.ts";
import { createComposerService } from "./composer.ts";
import { createCredentialRevisionReader, createManagedProviderSecrets, createProviderManager, createVendorCredentialsCoordinator, createVendorRuntimeResolver, type ProviderManager, type VendorCredentialsCoordinator } from "./provider-manager/index.ts";
import { createVendorSyncService } from "./vendor-sync/index.ts";
import { createCapabilityInventory } from "./pm-capabilities/inventory.ts";
import {
  DAEMON_VENDORS,
  createVendorCatalogSources,
  createVendorDrivers,
  type VendorCatalogSourceOptions,
  type VendorComposer,
  type VendorDriverDeps,
} from "./vendors/index.ts";
import { createWorkspaceFiles } from "./workspace-files.ts";
import { createSessionTokens, installHubShim, startAgentApi, type RunningAgentApi } from "./agent-api/index.ts";
import { createModelCatalogs, createMultiVendorDriver, type ModelCatalogs } from "./driver/index.ts";
import { applyWin32DeniedRootAcl, formatWin32MxcLogLine, getWin32MxcSupportStatus } from "./driver/write-scope.ts";
import { newBranchPr } from "./git/pr.ts";
import { createRepoLock, createMergeVerdictCache, addWorktree, probeWorkspace, probeDiffNumstat, probeHandoffGitNav, probePr, remoteBranchHead, resolveBranchTip, resolveCommit, syncWorktreeBranch } from "./git/index.ts";
import { createWorktreeBranchProbe } from "./git/worktree-branch.ts";
import { createDriverQuotaObserver } from "./quota/driver-observer.ts";
import { createObservedQuotaStore, loadPersistedSessionRateLimits } from "./quota/observed-quota.ts";
import { createCatalogModelBlockPredicate } from "./quota/vendor-health.ts";
import { createProviderQuota } from "./quota/provider-quota.ts";
import { vendorTranscriptPath } from "./driver/transcript.ts";
import type { LedgerOptions } from "./ledger/ledger.ts";
import {
  createSessionEndHandler,
  createSessionSendHandler,
  createSessionStartHandler,
  createReviewObserver,
  createReviewVerifyHandler,
  canDeliverSystemMessage,
  createWorktreeCreateHandler,
  createWorktreeSyncHandler,
  endedOnRevokedTokens,
} from "./handlers.ts";
import { createLaunchPreparer, createPersonaNoter } from "./launch.ts";
import { createMemoryEnvStore } from "./memory/env-store.ts";
import { createProjectCatalogRunner, type ProjectCatalogRunner } from "./project-catalog/runner.ts";
import { resolveRouterModel } from "./router/model-resolver.ts";
import { createRouterTurnPurposes, createRouterTurnRunner } from "./router/single-turn.ts";
import { createLedger, type SqliteLedger } from "./ledger/index.ts";
import { ensureFirstRunPm } from "./first-run-pm.ts";
import { startAgendaReminderLoop, type AgendaReminderLoop } from "./ledger/pm-agenda-reminders.ts";
import { startMemoryAuditLoop, type MemoryAuditLoop } from "./ledger/memory-audit-loop.ts";
import { prepareSentFilesDir } from "./sent-files.ts";
import { resolveUpload } from "./uploads.ts";
import { createCheckLauncher } from "./triggers/check-process.ts";
import { createTriggerLauncher } from "./triggers/launch.ts";
import { createTriggerRunner } from "./triggers/runner.ts";
import { startProjectTerminals } from "./terminal/service.ts";
import { createSetupRunner, type SetupRunner } from "./setup/index.ts";
import { wireSessionStopHandler } from "./stop-handler.ts";
import { createSkillFiles } from "./skill-files.ts";
import { DaemonAlreadyRunningError, acquireLock, createSessionStore, openStore, type Db, type DirLock } from "./store/index.ts";
import { StartupError } from "./startup-error.ts";
import { logsContainSecret, restrictLogsToOwner } from "./log-files.ts";
import { resolveStartupPaths } from "./startup-paths.ts";
import { loadOrCreateUiToken, loginUrl, rotateUiToken, startUiServer, type RunningUiServer } from "./ui-server/index.ts";
import type { DesktopWindowBridge } from "./desktop-window.ts";
import type { FolderPicker } from "./pick-folder.ts";
import { defaultDeviceName, loadOrCreateDevice, saveDevice } from "./device.ts";
import { createPeers, type Peers } from "./peers/index.ts";
import { AdminSocketInsecureError, startAdminSocket, type RunningAdminSocket } from "./admin/socket.ts";
import { createMesh, type Mesh, type MeshOptions } from "./mesh/index.ts";
import { meshListenPort } from "./mesh/listen-port.ts";
import { createPushService } from "./push/index.ts";
import {
  createFeishuAccountBot,
  createFeishuOfflineInbox,
  type FeishuAccountBot,
} from "./feishu/account-bot.ts";
import { createFeishuLease, createFeishuPeerCheckpointPort, createFeishuPeerSync, type FeishuPeerSync } from "./feishu/mesh.ts";
import { createFeishuService, type FeishuService, type FeishuServiceOptions } from "./feishu/service.ts";
import { createFeishuStore } from "./feishu/store.ts";
import {
  createLocalTargetPort,
  createRouterConfigSync,
  createRouterDispatcher,
  createRouterSandboxGuard,
  createRouterTargetRegistry,
  type RouterConfigSync,
  type RouterDispatcher,
  type RouterSandboxGuard,
  type RouterTargetRegistry,
} from "./router/index.ts";
import {
  createSleepInhibitor,
  denyWin32WorkerPipeAccess,
  ensureWin32ProtectedRootAcl,
  hardenWin32PrivateDirAcl,
  loadManagedWorktreeRoots,
  type SleepInhibitor,
} from "./platform/index.ts";

export const DEFAULT_STATIC_DIR = fileURLToPath(new URL("../../dist/web", import.meta.url));
const REPO_DIR = fileURLToPath(new URL("../..", import.meta.url));
const SELF_RELOAD_BUILD_LOG = "self-reload-build.log";

export interface DaemonOptions {
  observeWorker?: import("./platform/owned-execution.ts").Observe;
  env?: Record<string, string | undefined>;
  userHome: string;
  staticDir?: string;
  log?: (line: string) => void;
  autoRenew?: LedgerOptions["autoRenew"];
  mesh?: Partial<Pick<MeshOptions, "relayUrl" | "githubClientId" | "listenPort" | "listenHost" | "candidates" | "allowLoopback" | "github" | "fetch">>;
  feishu?: Pick<FeishuServiceOptions, "createTransport" | "register">;
  onSelfReload?: () => void;
  selfReloadDrainMaxMs?: number;
  onExternalShutdown?: () => void;
  folderPicker?: FolderPicker;
  desktopWindow?: DesktopWindowBridge;
}

export interface RunningDaemon {
  paths: HubPaths;
  port: number;
  url: string;
  stop(): Promise<void>;
}

function parsePort(raw: string | undefined): number {
  if (raw === undefined || raw === "") return DEFAULT_UI_PORT;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) throw new StartupError("bad_port", `现在是 ${raw}`);
  return port;
}

async function within(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<false>((resolve) => (timer = setTimeout(() => resolve(false), ms)));
  try {
    return await Promise.race([promise.then(() => true), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

async function initWin32DataDirAcls(stateDir: string, dataDir: string, runDir: string, syncBackupsDir: string, logsDir: string, sideChatMemory: ReturnType<typeof createDaemonSessionScope>["sideChatMemory"], env: Record<string, string | undefined>, log: (line: string) => void): Promise<void> {
  mkdirSync(runDir, { recursive: true, mode: 0o700 });
  mkdirSync(syncBackupsDir, { recursive: true, mode: 0o700 });
  try {
    await ensureWin32ProtectedRootAcl(stateDir, dataDir, { env });
    sideChatMemory.ensureRoot({ lock: false });
    await applyWin32DeniedRootAcl(stateDir, sideChatMemory.root, { env });
    for (const dir of [stateDir, runDir, dirname(syncBackupsDir), logsDir]) {
      let detail: string | null = null;
      if (!hardenWin32PrivateDirAcl(stateDir, dir, { env, onError: (msg) => { detail = msg; } })) {
        log(`${LOG_PREFIX} Windows 私密目录 ACL 加固失败（${dir}）：${detail ?? "unknown error"}`);
      }
    }
  } catch (aclErr) {
    log(`${LOG_PREFIX} Windows 目录安全 ACL 初始化提示：${aclErr instanceof Error ? aclErr.message : String(aclErr)}`);
  }
}

function loadUiTokenSecurely(paths: HubPaths, log: (line: string) => void): string {
  const token = loadOrCreateUiToken(paths.uiTokenFile);
  if (!logsContainSecret(paths.logsDir, token)) return token;
  // Older builds printed the login link to stdout, which desktop shells and service managers capture in log files.
  log(`${LOG_PREFIX} 日志里留有界面令牌，已换新令牌（已登录的浏览器不受影响），新令牌写在 ${paths.uiTokenFile}`);
  return rotateUiToken(paths.uiTokenFile);
}

export async function startDaemon(options: DaemonOptions): Promise<RunningDaemon> {
  const env = options.env ?? process.env;
  const rawLog = options.log ?? ((line) => console.error(line));
  const paths = resolveStartupPaths(env, options.userHome);
  const memoryEnv = createMemoryEnvStore({ pmEnvDir: paths.pmEnvDir, roleEnvDir: paths.roleEnvDir });
  const log = (line: string) => rawLog(memoryEnv.redact(line));
  const port = parsePort(env[ENV_PORT]);
  const readonlyMcpCatalog = createReadonlyMcpCatalogService();

  // Setup commands stop first because they never call back into the ledger; the agent API closes after all agents exit because a last turn may still call hub.
  const parts: {
    backgroundWaits?: NodeJS.Timeout;
    agendaReminders?: AgendaReminderLoop; memoryAudit?: MemoryAuditLoop;
    autoRenew?: NodeJS.Timeout;
    archiveCleanup?: NodeJS.Timeout;
    worktreeCleanup?: WorktreeCleanup;
    resources?: DaemonResourcesHandle;
    handoverRunner?: HandoverRunner;
    catalogRunner?: ProjectCatalogRunner;
    setup?: SetupRunner;
    terminals?: Awaited<ReturnType<typeof startProjectTerminals>>;
    triggers?: ReturnType<typeof createTriggerRunner>;
    executor?: ActionExecutor;
    driver?: Driver;
    providerManager?: ProviderManager;
    models?: ModelCatalogs;
    commands?: CommandCatalogs;
    routerDispatcher?: RouterDispatcher;
    routerTargetRegistry?: RouterTargetRegistry;
    feishuAccountBot?: FeishuAccountBot;
    feishuPeerSync?: FeishuPeerSync;
    routerConfigSync?: RouterConfigSync;
    feishu?: FeishuService;
    sandboxGuard?: RouterSandboxGuard;
    ui?: RunningUiServer;
    peers?: Peers;
    mesh?: Mesh;
    admin?: RunningAdminSocket;
    agentApi?: RunningAgentApi;
    ledger?: SqliteLedger;
    db?: Db;
    lock?: DirLock;
    processLedger?: ProcessLedger;
    workerExit?: WorkerExit;
    uninstallProcessLedger?: () => void;
    uninstallDaemonProxy?: () => void;
    stopFileCleanup?: () => void;
    stopWorkerRetention?: () => void;
    cleanupSideChatRoot?: () => void;
    sleepInhibitor?: SleepInhibitor;
    selfReload?: SelfReloadController;
    unsubscribe: Unsubscribe[];
    quota?: ReturnType<typeof createProviderQuota>;
    credentials?: VendorCredentialsCoordinator;
  } = { unsubscribe: [] };
  const step = async (what: string, fn: () => unknown) => {
    try {
      await fn();
    } catch (error) {
      log(`${LOG_PREFIX} 关闭${what}时出错：${error instanceof Error ? error.message : String(error)}`);
    }
  };
  let closing = false;
  let ledgerClosed = false;
  const closingController = new AbortController();
  const shutdown = async () => {
    closing = true;
    parts.workerExit?.stopLaunching();
    closingController.abort();
    const checksStopped = parts.ledger?.triggerChecks.stop();
    const { backgroundWaits, autoRenew, archiveCleanup, worktreeCleanup, handoverRunner, setup, executor, driver, models, commands, ui, peers, mesh, admin, agentApi, db, lock } = parts;
    const closingReload = parts.selfReload ? step("热重启", () => within(parts.selfReload!.close(), PROBE_SHUTDOWN_DRAIN_MS)) : null;
    const closingQuota = parts.quota ? step("额度探测", () => within(parts.quota!.close(), PROBE_SHUTDOWN_DRAIN_MS)) : null;
    const closingCredentials = parts.credentials ? step("凭据版本检测", () => within(parts.credentials!.close(), PROBE_SHUTDOWN_DRAIN_MS)) : null;
    await step("只读 MCP 探测", () => readonlyMcpCatalog.close());
    if (backgroundWaits) clearInterval(backgroundWaits);
    parts.agendaReminders?.stop(); parts.memoryAudit?.stop();
    if (autoRenew) clearInterval(autoRenew);
    if (archiveCleanup) clearInterval(archiveCleanup);
    if (worktreeCleanup) await step("worktree 自动清理", () => worktreeCleanup.stop());
    if (parts.resources) await step("资源巡检", () => parts.resources!.stop());
    parts.sleepInhibitor?.stop();
    // Handover runners report aborts to the ledger, so they stop before the executor and the database.
    if (handoverRunner) {
      await step("后台写交接", async () => {
        if (!(await within(handoverRunner.stop(), HANDOVER_STOP_GRACE_MS))) throw new Error(`${HANDOVER_STOP_GRACE_MS / 1000} 秒没收完，不再等`);
      });
    }
    // Background handover writers report back to the ledger and end router sessions, so they stop before the driver and the database.
    if (parts.catalogRunner) {
      const catalogRunner = parts.catalogRunner;
      await step("后台写项目档案", async () => {
        if (!(await within(catalogRunner.stop(), HANDOVER_STOP_GRACE_MS))) throw new Error(`${HANDOVER_STOP_GRACE_MS / 1000} 秒没收完，不再等`);
      });
    }
    parts.stopFileCleanup?.();
    parts.stopWorkerRetention?.();
    if (parts.terminals) await step("项目终端", () => parts.terminals!.shutdown());
    if (setup) await step("准备命令", () => setup.shutdown());
    if (parts.triggers) {
      const triggers = parts.triggers;
      await step("触发器", async () => {
        if (!(await within(Promise.all([triggers.close(), checksStopped]), PROBE_SHUTDOWN_DRAIN_MS))) throw new Error(`${PROBE_SHUTDOWN_DRAIN_MS / 1000} 秒没收完，不再等`);
      });
    }
    parts.feishuAccountBot?.close();
    if (parts.feishuPeerSync) await step("飞书跨机同步", () => parts.feishuPeerSync!.close());
    if (parts.routerConfigSync) await step("总助配置跨机同步", () => parts.routerConfigSync!.close());
    if (parts.feishu) await step("飞书", () => parts.feishu!.close());
    if (parts.routerDispatcher) await step("总助分派引擎", () => parts.routerDispatcher!.close());
    if (executor) {
      await step("执行器", async () => {
        const stopped = executor.stop();
        // Actions may be waiting for claude to start; after a short wait the driver closes and they end with it.
        if (!(await within(stopped, EXECUTOR_STOP_GRACE_MS)) && driver) {
          await driver.shutdown();
          await stopped;
        }
      });
    }
    if (driver) await step("驱动层", () => driver.shutdown());
    if (parts.providerManager) await step("厂商安装与登录管理", () => parts.providerManager!.close());
    if (models) await step("模型名单", () => models.close());
    if (commands) await step("命令列表", () => commands.close());
    if (admin) await step("管理 socket", () => admin.close());
    // Stop peer requests and mesh links before the UI server, because the entry proxies through it.
    parts.routerTargetRegistry?.close();
    peers?.close();
    if (mesh) await step("账号组网", () => mesh.close());
    if (ui) await step("界面服务", () => ui.close());
    if (agentApi) {
      await step("agent 接口", async () => {
        if (!(await within(agentApi.close(), AGENT_API_CLOSE_MS))) throw new Error(`${AGENT_API_CLOSE_MS / 1000} 秒没关完，不再等`);
      });
    }
    parts.sandboxGuard?.clear();
    // All agents have exited; flush queued events whose reply attachments are still copying before closing the database.
    if (parts.ledger) {
      const ledger = parts.ledger;
      await step("账本事件", async () => {
        if (!(await within(ledger.settleDriverEvents(), LEDGER_SETTLE_ON_SHUTDOWN_MS))) {
          throw new Error(`${LEDGER_SETTLE_ON_SHUTDOWN_MS / 1000} 秒没落完，不再等`);
        }
      });
    }
    ledgerClosed = true;
    for (const off of parts.unsubscribe.splice(0)) off();
    if (closingReload) await closingReload;
    if (closingQuota) await closingQuota;
    if (closingCredentials) await closingCredentials;
    if (parts.processLedger) await step("子进程记录", () => parts.processLedger!.shutdown({ timeoutMs: PROCESS_LEDGER_SHUTDOWN_WAIT_MS, observed: parts.workerExit }));
    await parts.workerExit?.close();
    if (db) await step("数据库", () => db.close());
    parts.uninstallProcessLedger?.();
    parts.uninstallDaemonProxy?.();
    parts.cleanupSideChatRoot?.();
    if (lock) await step("目录锁", () => lock.release());
  };

  try {
    // Before anything that can fail startup, so a failed upgrade still leaves no world-readable log holding the token.
    for (const failure of restrictLogsToOwner(paths.logsDir)) log(`${LOG_PREFIX} 日志权限没收紧：${failure}`);
    parts.lock = acquireLock(paths.lockFile);
    const daemonProxy = createDaemonProxy({ baseEnv: env });
    parts.uninstallDaemonProxy = installDaemonProxy(daemonProxy);
    const proxySummary = daemonProxy.formatSummary();
    if (proxySummary !== null) log(`${LOG_PREFIX} 已启用出站代理：${proxySummary}`);
    const { db, migration, autoVacuum } = openStore(paths, { sharedAccess: env[ENV_DB_SHARED_ACCESS] === "1" });
    parts.db = db;
    const workerExit = parts.workerExit = prepareResources(db, openWorkerExit(db, options.observeWorker,
      (id) => !closing && parts.ledger?.waitsForStop?.(id) !== true), paths.childProcessesFile);
    const processLedger = createProcessLedger({ file: paths.childProcessesFile, log });
    parts.processLedger = processLedger;
    try {
      await processLedger.reapStale();
    } catch (error) {
      log(`${LOG_PREFIX} 回收上次残留的子进程出错：${error instanceof Error ? error.message : String(error)}`);
    }
    parts.uninstallProcessLedger = installProcessLedger(processLedger);
    const backupFile = autoVacuum.backupFile ?? migration.backupFile;
    if (autoVacuum.converted) {
      log(`${LOG_PREFIX} 账本数据库已改成增量回收模式（整库重建了一次${backupFile ? `，重建前的备份：${backupFile}` : ""}）`);
    } else if (autoVacuum.error !== undefined) {
      log(`${LOG_PREFIX} 账本数据库改成增量回收模式没成，本次跳过（不影响运行，下次启动再试）：${autoVacuum.error}`);
    }
    // Sandbox rules and git worktree list both use real paths (macOS /var is /private/var), so these directories are realpath'd once and shared.
    mkdirSync(paths.worktreesDir, { recursive: true });
    mkdirSync(paths.pmMemoryDir, { recursive: true, mode: 0o700 });
    mkdirSync(paths.roleMemoryDir, { recursive: true, mode: 0o700 });
    mkdirSync(paths.pmEnvDir, { recursive: true, mode: 0o700 });
    mkdirSync(paths.roleEnvDir, { recursive: true, mode: 0o700 });
    // Agents receive upload paths under this real path, so it is realpath'd too.
    mkdirSync(paths.uploadsDir, { recursive: true, mode: 0o700 });
    const uploadsDir = realpathSync.native(paths.uploadsDir);
    prepareSentFilesDir(paths.sentFilesDir);
    const sentFilesDir = realpathSync.native(paths.sentFilesDir);
    parts.stopFileCleanup = startFileCleanup({ uploadsDir, sentFilesDir, setupLogsDir: paths.setupLogsDir, setupLogPolicy: setupLogPolicy(db) }, log);
    const sessionScope = createDaemonSessionScope({ ledgerFile: paths.sessionTmpFile, sideChatMemoryLedgerFile: paths.sideChatMemoryFile, env, log });
    const dataDir = realpathSync.native(paths.home);
    const stateDir = realpathSync.native(paths.stateDir);
    const worktreesDir = realpathSync.native(paths.worktreesDir);
    const pmMemoryDir = realpathSync.native(paths.pmMemoryDir);
    const roleMemoryDir = realpathSync.native(paths.roleMemoryDir);
    if (process.platform === "win32") {
      await initWin32DataDirAcls(stateDir, dataDir, paths.runDir, paths.syncBackupsDir, paths.logsDir, sessionScope.sideChatMemory, env, log);
      log(`${LOG_PREFIX} ${formatWin32MxcLogLine(getWin32MxcSupportStatus(), "startup")}`);
    }
    sessionScope.sideChatMemory.ensureRoot();
    parts.cleanupSideChatRoot = () => sessionScope.sideChatMemory.cleanupEmptyRoot();
    const providerSecrets = createManagedProviderSecrets(paths.providerSecretsFile, {
      log: (line) => log(`${LOG_PREFIX} ${line}`),
    });
    const vendorRuntime = createVendorRuntimeResolver({
      paths,
      userHome: options.userHome,
      baseEnv: env,
      secrets: providerSecrets,
    });
    const dynamicExecutablePaths = Object.fromEntries(
      AGENT_VENDORS.map((vendor) => [vendor, () => vendorRuntime.resolveExecutablePath(vendor)]),
    ) as Record<AgentVendor, () => string>;
    const observedQuota = createObservedQuotaStore({ db });
    observedQuota.hydrateFromRateLimits(loadPersistedSessionRateLimits(db));
    const credentialRevisions = createCredentialRevisionReader({ runtime: vendorRuntime });
    const credentials = parts.credentials = createVendorCredentialsCoordinator({
      revisions: credentialRevisions, installed: (v) => !closing && vendorRuntime.installed(v),
      invalidateDriverAuth: (v) => { if (!closing) parts.driver?.invalidateVendorAuth?.(v); },
      clearVendorRateLimits: (v) => { if (!closing) parts.ledger?.clearVendorRateLimitRejections?.(v); },
      clearObservedQuota: (v) => { if (!closing) observedQuota.clearVendor(v); },
      refreshQuota: (v) => { if (!closing) void parts.quota?.requestRefresh({ vendor: v, force: true }).catch((err: unknown) => log(`${LOG_PREFIX} 刷新 ${v} 额度出错：${err instanceof Error ? err.message : String(err)}`)); },
      refreshModels: (v) => { if (!closing) void parts.models?.list({ vendor: v, refresh: true }).catch((err: unknown) => log(`${LOG_PREFIX} 刷新 ${v} 模型名单出错：${err instanceof Error ? err.message : String(err)}`)); },
    });
    const models = createModelCatalogs({
      cacheFile: paths.modelCatalogCacheFile,
      sources: createVendorCatalogSources(
        Object.fromEntries(
          AGENT_VENDORS.map((vendor) => [
            vendor,
            {
              path: () => vendorRuntime.resolveExecutablePath(vendor),
              cwd: options.userHome,
              env: () => vendorRuntime.resolveVendorEnv(vendor),
              installed: () => vendorRuntime.installed(vendor),
              fingerprint: () => vendorRuntime.catalogFingerprint(vendor),
            },
          ]),
        ) as Record<AgentVendor, VendorCatalogSourceOptions>,
      ),
      onInputsChanged: (vendor) => { if (!closing) credentials.onVendorCredentialsChanged(vendor); },
      onProbeStateChanged: (vendor) => { if (!closing) { observedQuota.clearVendorAuth(vendor); credentialRevisions.invalidate(vendor); } },
      log,
    });
    parts.models = models;
    const quota = createProviderQuota(vendorRuntime, { onFetched: (v, res, probedAt) => { if (!closing) observedQuota.reconcileFetched(v, res, probedAt); }, onBeforeRefresh: async (v, signal) => { if (!closing && !signal.aborted) await credentials.syncExternalChanges(v, { signal }); } });
    parts.quota = quota;
    const providerManager = createProviderManager({
      runtime: vendorRuntime, models,
      onVendorChanged: (vendor) => { if (!closing) credentials.onVendorCredentialsChanged(vendor, { refreshQuota: true }); },
      onRefresh: async (signal) => { if (!closing && !signal.aborted) await credentials.syncExternalChanges(undefined, { signal }); },
      log: (line) => log(`${LOG_PREFIX} ${line}`),
    });
    parts.providerManager = providerManager;
    const device = loadOrCreateDevice(paths.deviceFile, defaultDeviceName(hostname()));
    const ledger = createLedger(db, {
      workerExit, models, observedQuota, newBranchPr, worktreeBranchProbe: createWorktreeBranchProbe(),
      deviceId: device.id, deviceName: () => device.name,
      onRouterConfigChanged: () => { if (!closing) parts.routerConfigSync?.onLocalConfigChanged(); },
      knownCommands: (session) => parts.commands?.cached(session) ?? null,
      pmHomeRoot: paths.pmHomeDir,
      sideChatHomeDir: paths.sideChatHomeDir,
      personasDir: paths.personasDir,
      pmMemoryDir,
      roleMemoryDir,
      roleMemoryDirOf: (sessionId) => sessionScope.sideChatMemory.get(sessionId),
      pmEnvDir: paths.pmEnvDir,
      roleEnvDir: paths.roleEnvDir,
      memoryEnv,
      dataHome: paths.home,
      worktreesDir,
      extraWorktreeRoots: () => loadManagedWorktreeRoots(stateDir, worktreesDir),
      launchDir: paths.launchDir,
      setupLogsDir: paths.setupLogsDir,
      uploadsDir,
      sentFilesDir,
      findTranscript: (ref) => vendorTranscriptPath(ref),
      skillFiles: createSkillFiles({ launchDir: paths.launchDir, userHome: options.userHome, env }),
      ...(options.autoRenew ? { autoRenew: options.autoRenew } : {}),
      onHandoverClaimable: () => { if (!closing) parts.handoverRunner?.wake(); },
      onHandoverAbort: (id) => { if (!closing) parts.handoverRunner?.abort(id); },
      onCatalogClaimable: () => parts.catalogRunner?.wake(),
      onStopSettled: () => { if (!closing) parts.executor?.wake(); },
      isSessionBusy: (id) => parts.driver?.isBusy?.(id) ?? false,
      isSessionExclusiveHeld: (id) => parts.driver?.isSessionExclusiveHeld?.(id) ?? false,
      log,
    });
    parts.ledger = ledger;
    parts.unsubscribe.push(() => ledger.close());
    const sessions = createSessionStore(db);
    const sleepInhibitor = createSleepInhibitor();
    parts.sleepInhibitor = sleepInhibitor;
    const busySessions = createBusySessions();
    parts.unsubscribe.push(
      ledger.onChange((change) => {
        if (change.type === "session.status") sleepInhibitor.onSessionStatus(change.data.session);
        if (change.type === "session.status" || change.type === "session.created") busySessions.onSessionStatus(change.data.session);
      }),
    );
    const tokens = createSessionTokens();
    const sandboxGuard = parts.sandboxGuard = createRouterSandboxGuard();
    const routerTurnPurposes = createRouterTurnPurposes();
    const capabilityInventory = createCapabilityInventory({ ctx: { userHome: options.userHome ?? homedir(), env } });
    const agentApi = await startAgentApi({
      workerExit,
      ledger,
      tokens,
      runDir: paths.runDir,
      hubSock: paths.hubSock,
      env,
      log,
      models, quota: { observed: observedQuota, getSnapshot: quota.getSnapshot },
      refreshVendor: (vendor) => models.ensureUsable(vendor),
      capabilityInventory,
      sandboxGuard,
      terminals: () => parts.terminals,
      ...(options.onSelfReload
        ? {
            selfReload: (input: { sessionId: number; build: boolean; cancel?: boolean; status?: boolean }) =>
              handleSelfReloadCall(parts.selfReload, input),
            selfReloadStatus: () => parts.selfReload?.status(),
          }
        : {}),
      onRouterDispatch: async (sessionId, commandId, payload) => {
        if (!parts.routerDispatcher) throw new LedgerRequestError("conflict", "总助分派引擎尚未就绪");
        return parts.routerDispatcher.handleAgentDispatch(sessionId, commandId, payload);
      },
    });
    parts.agentApi = agentApi;
    installHubShim({ binDir: paths.hubBinDir, env });
    let loggedWin32MxcFallback = false;
    let loggedWin32MxcTriggerRejected = false;
    const prepareLaunch = createLaunchPreparer({
      readonlyMcpCatalog, env, homeDir: options.userHome,
      launchDir: paths.launchDir,
      dataDir,
      stateDir,
      sideChatHomeDir: paths.sideChatHomeDir,
      pmMemoryDir,
      roleMemoryDir,
      memoryEnv,
      worktreesDir,
      protectedRoots: () => loadManagedWorktreeRoots(stateDir, worktreesDir),
      getLaunchContext: (sessionId) => ledger.getLaunchContext(sessionId),
      tokens: endedOnRevokedTokens(tokens),
      hubSock: agentApi.socketPath,
      hubBinDir: paths.hubBinDir,
      basePath: () => vendorRuntime.effectivePath(),
      vendorAvailability: () => Object.fromEntries(AGENT_VENDORS.map((vendor) => [vendor, models.availability(vendor)])),
      routerPurposeOf: routerTurnPurposes.of,
      capabilityPolicies: ledger,
      capabilityInventory,
      onWin32FusaFallback: (status) => {
        if (loggedWin32MxcFallback) return;
        loggedWin32MxcFallback = true;
        log(`${LOG_PREFIX} ${formatWin32MxcLogLine(status, "fusa_fallback")}`);
      },
      sessionTmp: sessionScope.tmp, sideChatMemory: sessionScope.sideChatMemory, sessionTagNonce: sessionScope.tagNonce, parentSessionTag: sessionScope.parentTag,
    });
    const personaNote = createPersonaNoter((sessionId, since) => ledger.personaUpdate(sessionId, since));
    const launch = { appApprovals: ledger.appApprovals, canDeliverSystemMessage: canDeliverSystemMessage.bind(null, ledger), store: sessions, log, redact: memoryEnv.redact, prepareLaunch, personaNote, pmMemoryDir, roleMemoryDir, activeRoleIdsForPm: ledger.activeRoleIdsForPm, sessionPreamble: (sessionId: number, options?: { readonly reservedBytes?: number }) => ledger.sessionPreamble(sessionId, options), deliverySuffix: ledger.deliverySuffix, onSessionQuiescent: (sessionId: number) => ledger.onSessionQuiescent?.(sessionId) };
    const quotaObserver = createDriverQuotaObserver({ sessions, models, observedQuota });
    const driver = createMultiVendorDriver({
      store: sessions,
      onCallError: (sessionId, error) => { if (!closing) quotaObserver.observeCallError(sessionId, error); },
      drivers: createVendorDrivers(
        Object.fromEntries(
          AGENT_VENDORS.map((vendor): [AgentVendor, VendorDriverDeps] => [
            vendor,
            {
              executablePath: () => vendorRuntime.resolveExecutablePath(vendor),
              workerExit,
              env: () => vendorRuntime.resolveManagedDriverEnv(vendor),
              homeDir: options.userHome,
              credentialRevision: (force) => closing ? Promise.resolve(null) : credentialRevisions.read(vendor, { force }),
              onCredentialChanged: () => { if (!closing) credentials.onVendorCredentialsChanged(vendor, { refreshQuota: true, refreshModels: true }); },
              ...launch,
              ...(vendorSpec(vendor).capabilities.explicitDefaultModel
                ? {
                    defaultModel: async () => (await models.list({ vendor })).find((c) => c.vendor === vendor)?.defaultModelId ?? null,
                  }
                : {}),
            },
          ]),
        ) as Record<AgentVendor, VendorDriverDeps>,
      ),
    });
    parts.driver = driver; workerExit?.setDriver(driver);
    parts.unsubscribe.push(driver.onEvent((sessionId, event) => ledger.applyDriverEvent(sessionId, event)));
    const commands = createCommandCatalogs({
      protectedSession: workerExit?.protectedSession,
      vendors: Object.fromEntries(
        AGENT_VENDORS.map((vendor) => [
          vendor,
          DAEMON_VENDORS[vendor].createComposer({
            executablePath: () => vendorRuntime.resolveExecutablePath(vendor),
            env: () => vendorRuntime.resolveVendorEnv(vendor),
          }),
        ]),
      ) as Record<AgentVendor, VendorComposer>,
      queryRunning: (sessionId) => driver.queryCommands(sessionId),
      resolveCapabilities: createSessionCapabilitiesResolver({ sessions, ledger, capabilityInventory, signal: closingController.signal }),
      log,
    });
    parts.commands = commands;
    parts.unsubscribe.push(
      driver.onEvent((sessionId, event) => {
        if (event.type !== "commands.changed") return;
        const session = sessions.get(sessionId);
        if (session) commands.update(session, event.commands);
      }),
    );
    parts.unsubscribe.push(driver.onEvent((sessionId, event) => { if (!closing) quotaObserver(sessionId, event); }));

    await driver.cleanupStale();
    void sessionScope.sweepStartupOrphans(db).catch((err) => log(`${LOG_PREFIX} 启动清理临时目录失败：${err instanceof Error ? err.message : String(err)}`));
    const recovered = ledger.recoverAfterRestart();
    if (recovered.resentMessageIds.length + recovered.requeuedMessageIds.length > 0) {
      log(`${LOG_PREFIX} 重启恢复：重发 ${recovered.resentMessageIds.length} 条，补发排队中的 ${recovered.requeuedMessageIds.length} 条`);
    }
    const synced = ledger.syncPersonaFiles();
    if (synced.recordedPmIds.length > 0) log(`${LOG_PREFIX} 发现 ${synced.recordedPmIds.length} 个手改过的性格设定文件，已记下修改`);
    await ensureFirstRunPm({ ledger, models, hasAnyPm: () => db.get("SELECT 1 AS x FROM pms LIMIT 1") !== undefined, defaultModel: env[ENV_DEFAULT_MODEL], log });

    const executor = createActionExecutor(db, ledger, { checkAction: workerExit?.gate.checkAction });
    const setup = createSetupRunner({ log });
    parts.setup = setup;
    const terminals = await startProjectTerminals(db, ledger, processLedger, sessionScope.tagNonce, log, options.userHome);
    parts.terminals = terminals;
    const sessionProcesses = createSessionProcessReaper({ db, activeTerminalTags: terminals.activeTagIds, tagNonce: sessionScope.tagNonce, ownerTag: sessionScope.ownerTag, sessionTmp: sessionScope.tmp });
    const deps = {
      workerExit, driver, ledger, sessions, observedQuota, defaultModelId: (v: AgentVendor) => models.current(v)?.defaultModelId ?? null, tokens, setup, probeDiffNumstat, probeHandoffGitNav, probePr,
      shutdownSignal: closingController.signal,
      sessionTmp: sessionScope.tmp, sideChatMemory: sessionScope.sideChatMemory, reapSessionProcesses: sessionProcesses.reapSession,
      onSessionEnded: (sessionId: number) => { if (!closing && ledger.isReviewWorktreeSession(sessionId)) parts.worktreeCleanup?.scheduleReviewCleanup(); },
    };
    executor.register("session.start", createSessionStartHandler(deps));
    executor.register("session.send", createSessionSendHandler(deps));
    executor.register("session.end", createSessionEndHandler(deps));
    const observeReview = createReviewObserver({ resolveCommit, remoteBranchHead, probePr });
    executor.register("review.verify", createReviewVerifyHandler({ ledger, observeReview, shutdownSignal: closingController.signal }));
    executor.register("worktree.sync", createWorktreeSyncHandler({ workerExit, ledger, syncWorktree: syncWorktreeBranch }));
    executor.register("worktree.create", createWorktreeCreateHandler({
        workerExit, shutdownSignal: closingController.signal, ledger, resolveTip: resolveBranchTip, probePr, addWorktree, setup,
        setupLogPath: (workerId) => workerSetupLogPath(paths.setupLogsDir, workerId),
        sessionTmp: sessionScope.tmp,
        sessionTagEnv: sessionScope.ownerEnv,
        onDisposableWorktreeEnded: () => { if (!closing) parts.worktreeCleanup?.scheduleReviewCleanup(); },
        resolveWorktreePlacement: createWorktreePlacementResolver({ db, dataDir, worktreesDir, stateDir, env, log }),
      }),
    );
    parts.unsubscribe.push(
      ledger.onActionEnqueued((action) => {
        if (action.type === "session.end" && !workerExit?.bindEnd(action.params)?.stale()) driver.markEnding?.(action.params.sessionId);
        executor.wake();
      }),
      wireSessionStopHandler({ ledger, driver, setup, isClosing: () => closing, log }),
    );
    // Triggers belong to PMs, not sessions, so they resume before any session starts and keep their deadlines.
    const triggerOptions: Parameters<typeof createTriggerLauncher>[0] = {
      dataDir, stateDir, protectedRoots: () => loadManagedWorktreeRoots(stateDir, worktreesDir), tagNonce: sessionScope.tagNonce, homeDir: options.userHome, baseEnv: env,
      onWin32MxcRejected: (status) => {
        if (loggedWin32MxcTriggerRejected) return;
        loggedWin32MxcTriggerRejected = true;
        log(`${LOG_PREFIX} ${formatWin32MxcLogLine(status, "trigger_rejected")}`);
      },
    };
    ledger.triggerChecks.install(createCheckLauncher(triggerOptions));
    const triggerRunner = createTriggerRunner({ ...ledger.triggers, run: createTriggerLauncher(triggerOptions), log: (line) => log(`${LOG_PREFIX} ${line}`) });
    parts.triggers = triggerRunner;
    parts.unsubscribe.push(ledger.triggers.onChanged(triggerRunner.notifyChanged), ledger.triggers.onTargetIdle(triggerRunner.notifyTargetIdle));
    triggerRunner.start();
    parts.executor = executor;
    executor.start();
    const runBackgroundWaits = () => {
      try {
        ledger.runDueBackgroundWaits(Date.now());
      } catch (error) {
        log(`${LOG_PREFIX} Background wait check failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    };
    runBackgroundWaits();
    parts.backgroundWaits = setInterval(runBackgroundWaits, BACKGROUND_WAIT_TICK_MS);
    parts.agendaReminders = startAgendaReminderLoop({ run: (now) => ledger.runDueAgendaReminders(now), tickMs: PM_AGENDA_REMINDER_TICK_MS, log });
    parts.memoryAudit = startMemoryAuditLoop({ run: (now) => ledger.runMemoryAudit(now), tickMs: MEMORY_AUDIT_TICK_MS, log });
    const purgeArchivedPms = () => {
      try {
        const purged = ledger.purgeExpiredArchivedPms(Date.now());
        if (purged.length > 0) log(`${LOG_PREFIX} 已清理到期归档项目经理：${purged.join(", ")}`);
      } catch (error) {
        log(`${LOG_PREFIX} 清理到期归档项目经理出错：${error instanceof Error ? error.message : String(error)}`);
      }
    };
    purgeArchivedPms();
    parts.archiveCleanup = setInterval(purgeArchivedPms, PM_ARCHIVE_CLEANUP_INTERVAL_MS);
    const feishuOfflineInbox = createFeishuOfflineInbox(db);
    const feishuPostsStore = createFeishuStore(db);
    parts.stopWorkerRetention = startWorkerRetention({ ledger, db, feishuPosts: feishuPostsStore, feishuOfflineInbox, log });
    const gitCleanup = { repoLock: createRepoLock(), mergeVerdicts: createMergeVerdictCache() };
    parts.worktreeCleanup = startWorktreeCleanup({ ...gitCleanup, ledger, worktreesDir, extraWorktreeRoots: () => loadManagedWorktreeRoots(stateDir, worktreesDir), log });
    parts.resources = startDaemonResources({ ...gitCleanup, db, paths, ledger, worktrees: parts.worktreeCleanup, sessionScope, sessionProcesses, runningTriggerIds: () => new Set([...triggerRunner.runningIds(), ...ledger.triggerChecks.runningIds()]), processLedger, feishuPosts: feishuPostsStore, feishuOfflineInbox, uploadsDir, sentFilesDir, extraWorktreeRoots: () => loadManagedWorktreeRoots(stateDir, worktreesDir), log });
    const runAutoRenew = () => {
      try {
        ledger.runAutoRenew();
      } catch (error) {
        log(`${LOG_PREFIX} 自动换新会话出错：${error instanceof Error ? error.message : String(error)}`);
      }
    };
    runAutoRenew();
    parts.autoRenew = setInterval(runAutoRenew, AUTO_RENEW_TICK_MS);
    const handoverRunner = createHandoverRunner({
      ledger, executablePaths: dynamicExecutablePaths, pmMemoryDir, roleMemoryDir,
      prepareLaunch: (session) => {
        if (workerExit?.protectedSession(session.id)) throw new Error("Protected Worker handover unavailable");
        return prepareLaunch(session);
      },
      activeRoleIdsForPm: ledger.activeRoleIdsForPm, canTouchLedger: () => !ledgerClosed, log,
      acquireSessionExclusive: (id) => driver.acquireSessionExclusive?.(id) ?? Promise.resolve(() => {}),
      onSessionExclusiveReleased: (id) => { if (!closing) { parts.executor?.wake(); ledger.onSessionQuiescent?.(id); } },
    });
    parts.handoverRunner = handoverRunner;
    handoverRunner.start();
    const runRouterTurn = createRouterTurnRunner({ ledger, driver, tokens, purposes: routerTurnPurposes, stateDir, launchDir: paths.launchDir, log });
    const catalogRunner = createProjectCatalogRunner({
      ledger: ledger.projectCatalog,
      runTurn: runRouterTurn,
      resolveModel: async (opts) => { const cats = await models.list(); return resolveRouterModel(ledger.getRouterSettings(), cats, { isBlocked: createCatalogModelBlockPredicate(cats, observedQuota), ...(opts?.excludeVendors ? { excludeVendors: opts.excludeVendors } : {}) }); },
      log,
    });
    parts.catalogRunner = catalogRunner;
    catalogRunner.start();
    const scanStartedAt = performance.now();
    const queuedCatalogs = ledger.projectCatalog.scanAtStartup(Date.now());
    log(`${LOG_PREFIX} 项目档案：启动扫描 ${(performance.now() - scanStartedAt).toFixed(1)} 毫秒，${queuedCatalogs} 个项目要写档`);

    const token = loadUiTokenSecurely(paths, log);
    const staticDir = options.staticDir ?? DEFAULT_STATIC_DIR;
    const webBuild = options.onSelfReload
      ? createStagedWebBuild({ repoDir: REPO_DIR, staticDir, logPath: join(paths.logsDir, SELF_RELOAD_BUILD_LOG), log })
      : null;
    const initialReloadFailure = webBuild?.recover() ?? null;
    if (!existsSync(staticDir)) log(`${LOG_PREFIX} 没找到网页文件 ${staticDir}，先跑 pnpm build`);
    const composer = createComposerService({ ledger, commands, files: createWorkspaceFiles() });
    const vendorSync = createVendorSyncService({
      userHome: options.userHome,
      env,
      backupsDir: paths.syncBackupsDir,
      listProjectFolders: () =>
        db
          .all<{ path: string; project_name: string }>(
            `SELECT f.path AS path, p.name AS project_name
             FROM project_folders f JOIN projects p ON p.id = f.project_id
             WHERE f.removed_at IS NULL AND p.status = 'active'
             ORDER BY f.id ASC LIMIT ?`,
            MAX_VENDOR_SYNC_PROJECT_FOLDERS,
          )
          .map((row) => ({ path: row.path, projectName: row.project_name })),
    });
    const rotateToken = () => {
      const next = rotateUiToken(paths.uiTokenFile);
      log(`${LOG_PREFIX} 已全部退出，登录令牌已换新，写在 ${paths.uiTokenFile}`);
      return next;
    };
    const push = createPushService({
      vapidFile: paths.pushVapidFile,
      subscriptionsFile: paths.pushSubscriptionsFile,
      ledger,
      device,
      log: (line) => log(`${LOG_PREFIX} ${line}`),
    });
    parts.unsubscribe.push(() => push.close());
    const meshOptions = options.mesh ?? {};
    const mesh = await createMesh({
      identityDir: paths.meshDir,
      accountFile: paths.accountFile,
      trustFile: paths.peersFile,
      device,
      platform: process.platform,
      relayUrl: meshOptions.relayUrl ?? env[ENV_RELAY_URL] ?? MESH_DEFAULT_RELAY_URL,
      githubClientId: meshOptions.githubClientId ?? env[ENV_GITHUB_CLIENT_ID] ?? MESH_GITHUB_CLIENT_ID,
      listenPort: meshOptions.listenPort ?? meshListenPort(env, port),
      ...(meshOptions.listenHost !== undefined ? { listenHost: meshOptions.listenHost } : {}),
      ...(meshOptions.candidates ? { candidates: meshOptions.candidates } : {}),
      ...(meshOptions.allowLoopback ? { allowLoopback: true } : {}),
      ...(meshOptions.github ? { github: meshOptions.github } : {}),
      ...(meshOptions.fetch ? { fetch: meshOptions.fetch } : {}),
      onConnection: (connection) => {
        if (parts.ui === undefined) connection.socket.destroy();
        else parts.ui.acceptMeshConnection(connection);
      },
      log: (line) => log(`${LOG_PREFIX} ${line}`),
    });
    parts.mesh = mesh;
    const peers = createPeers({
      device,
      saveName: (name) => {
        device.name = name;
        saveDevice(paths.deviceFile, device);
      },
      mesh,
      log,
    });
    parts.peers = peers;
    const sha = (value: string) => createHash("sha256").update(value).digest();
    try {
      parts.admin = await startAdminSocket({
        runDir: paths.runDir,
        socketPath: paths.adminSock,
        authorize: (given) => {
          try {
            return timingSafeEqual(sha(given), sha(readFileSync(paths.uiTokenFile, "utf8").trim()));
          } catch {
            return false;
          }
        },
        feishu: () => parts.feishu?.setup,
        mesh: () => parts.mesh,
        ...(options.onExternalShutdown ? { onShutdown: options.onExternalShutdown } : {}),
        // The Windows admin pipe lives outside the data dir, so it must get DENY FusaWorker before serving; on POSIX the OS sandbox blocks run/admin.sock.
        ...(process.platform === "win32" ? { secure: (pipe: string) => denyWin32WorkerPipeAccess(stateDir, pipe, { env }) } : {}),
        env,
        log: (line) => log(`${LOG_PREFIX} ${line}`),
      });
    } catch (adminErr) {
      if (adminErr instanceof AdminSocketInsecureError) {
        log(`${LOG_PREFIX} ${adminErr.message}`);
      } else if (
        (adminErr as NodeJS.ErrnoException | null)?.code === "EADDRINUSE" ||
        (adminErr instanceof Error && adminErr.message.includes("已有守护进程在跑"))
      ) {
        throw new DaemonAlreadyRunningError(0);
      } else {
        throw adminErr;
      }
    }
    const routerLocalPort = createLocalTargetPort({
      ...(options.observeWorker ? { probeWorkspace: (folder: string) => probeWorkspace(folder, { metadataOnly: true }) } : {}),
      deviceId: device.id,
      deviceName: () => device.name,
      ledger,
      uploadsDir,
      refreshVendor: (vendor) => models.ensureUsable(vendor),
    });
    const routerTargetRegistry = createRouterTargetRegistry({
      localPort: routerLocalPort,
      peers,
      uploadsDir,
    });
    parts.routerTargetRegistry = routerTargetRegistry;
    const routerDispatcher = createRouterDispatcher({
      ledger,
      runTurn: runRouterTurn,
      sandboxGuard,
      targetRegistry: routerTargetRegistry,
      models, observedQuota,
      resolveAttachment: (id) => {
        const att = resolveUpload(uploadsDir, id);
        return att === null ? null : { id: att.id, name: att.name, mime: att.mime, size: att.size };
      },
    });
    parts.routerDispatcher = routerDispatcher;
    const { lease: feishuLease, unsubscribe: unsubscribeFeishuLease } = createFeishuLease(mesh, device.id, () => parts.feishu);
    const feishuPeerSync = createFeishuPeerSync({ mesh, feishu: () => parts.feishu, signal: closingController.signal, log: (line) => log(`${LOG_PREFIX} ${line}`) });
    parts.feishuPeerSync = feishuPeerSync;
    const routerConfigSync = createRouterConfigSync({ mesh, exportConfig: () => ledger.exportRouterConfig(), applyRemoteConfig: (payload) => ledger.applyRemoteRouterConfig(payload), signal: closingController.signal, log: (line) => log(`${LOG_PREFIX} ${line}`) });
    parts.routerConfigSync = routerConfigSync;

    const onlinePeers = new Set<string>();
    const onlineListeners = new Set<(id: string) => void>();
    const checkPeerTransitions = () => {
      const signed = mesh.status().state === "signed_in";
      const trustedPeers = signed ? mesh.trust.list().filter((p) => p.id !== mesh.selfId) : [];
      const trustedIds = new Set(trustedPeers.map((p) => p.id));
      for (const prevId of [...onlinePeers]) {
        if (!trustedIds.has(prevId) || !mesh.isOnline(prevId)) onlinePeers.delete(prevId);
      }
      for (const peer of trustedPeers) {
        if (!mesh.isOnline(peer.id) || onlinePeers.has(peer.id)) continue;
        onlinePeers.add(peer.id);
        for (const fn of onlineListeners) fn(peer.id);
        feishuPeerSync.onPeerOnline(peer.id);
        routerConfigSync.onPeerOnline(peer.id);
      }
    };

    parts.unsubscribe.push(
      unsubscribeFeishuLease,
      mesh.onChange(checkPeerTransitions),
      mesh.trust.onChange(() => {
        routerConfigSync.onTrustChanged();
        checkPeerTransitions();
      }),
    );

    const feishu = createFeishuService({
      db,
      ledger,
      router: routerDispatcher,
      models,
      secretsFile: paths.feishuSecretsFile,
      inboundStateFile: paths.feishuInboundFile,
      inboundRelay: mesh.relayCheckpoints,
      inboundPeers: createFeishuPeerCheckpointPort(mesh),
      uploadsDir,
      sentFilesDir,
      device,
      lease: feishuLease,
      mesh: {
        activeDevices: () => {
          const st = mesh.status();
          return st.state === "signed_in" ? Math.max(1, st.devices.filter((d) => d.online).length) : 1;
        },
        onAppChanged: (sync) => feishuPeerSync.pushApp(sync),
        pullPeerApp: () => feishuPeerSync.pullApp(),
        onChatsSynced: (chats) => feishuPeerSync.pushChats(chats),
        approvals: () => {
          const st = mesh.status();
          return st.state === "signed_in" ? { approvals: st.approvals, joinedIds: new Set(st.devices.map((d) => d.id)) } : null;
        },
        beginApproval: (requestId) => mesh.beginApproval(requestId),
        answerApproval: (requestId, match) => mesh.answerApproval(requestId, match),
        onChange: (fn) => mesh.onChange(fn),
      },
      ...(options.feishu ? options.feishu : {}),
      log: (line) => log(`${LOG_PREFIX} ${line}`),
    });
    const feishuAccountBot = createFeishuAccountBot({
      mesh: {
        selfId: device.id,
        deviceName: (id) => (id === device.id ? device.name : (mesh.trust.get(id)?.name ?? null)),
        isOnline: (id) => mesh.isOnline(id),
        post: async (id, path, body, timeoutMs) => {
          const res = await mesh.request(id, path, { method: "POST", body: JSON.stringify(body), timeoutMs });
          if (!res.ok) {
            const text = await res.text().catch(() => "");
            throw new Error(`HTTP ${res.status} ${text}`);
          }
          return await res.json();
        },
        onOnline: (fn) => {
          onlineListeners.add(fn);
          return () => onlineListeners.delete(fn);
        },
      },
      local: feishu,
      inbox: feishuOfflineInbox,
      log: (line) => log(`${LOG_PREFIX} ${line}`),
    });
    feishu.useAccountBot(feishuAccountBot);
    parts.feishuAccountBot = feishuAccountBot;
    parts.feishu = feishu;
    await feishu.start();
    checkPeerTransitions();
    if (options.onSelfReload) {
      const onSelfReload = options.onSelfReload;
      parts.selfReload = createSelfReload({
        busyReasons: () => {
          const reasons: string[] = [];
          const snapshots = ledger.busySessionSnapshots();
          if (snapshots.length > 0) {
            reasons.push(...describeBusySessionsForReload(snapshots, Date.now()));
          } else {
            const sessionsBusy = busySessions.count();
            if (sessionsBusy > 0) reasons.push(`${sessionsBusy} 个会话仍在忙碌`);
          }
          if (routerDispatcher.busy()) reasons.push("总助分派引擎有规划中或在途分派");
          if (handoverRunner.busy()) reasons.push("后台在写交接");
          if (catalogRunner.busy()) reasons.push("后台在写项目档案");
          if (db.get("SELECT 1 AS x FROM actions WHERE status = 'running' OR (status = 'pending' AND next_attempt_at <= ?) LIMIT 1", Date.now()) !== undefined) {
            reasons.push("执行器有待执行的动作");
          }
          return reasons;
        },
        // Router dispatch commands are not replayed after a restart; recoverAfterRestart marks them failed for the user to retry.
        unresumableReasons: () => {
          const reasons = ledger.turnsLostOnShutdown().map(({ sessionId, role }) => `${role === "pm" ? "项目经理" : "总助"}会话 ${sessionId} 正在回用户的消息`);
          if (routerDispatcher.busy()) reasons.push("总助在处理用户的指令");
          return reasons;
        },
        subscribe: (listener) => ledger.onChange(listener),
        initialFailure: initialReloadFailure,
        ...(webBuild ? { build: (signal: AbortSignal) => webBuild.build(signal), applyBuild: () => webBuild.apply(), cancelBuild: () => webBuild.cleanup() } : {}),
        restart: onSelfReload,
        ...(options.selfReloadDrainMaxMs !== undefined ? { drainMaxMs: options.selfReloadDrainMaxMs } : {}),
        log,
      });
    }
    parts.ui = await startUiServer({
      terminals,
      ledger,
      token,
      port,
      staticDir,
      uploadsDir,
      sentFilesDir,
      models,
      quota,
      composer,
      vendorSync,
      capabilityInventory,
      providers: providerManager,
      db,
      rotateToken,
      push,
      peers,
      mesh,
      feishu: feishu.setup,
      feishuPeer: {
        acceptInbound: (body) => feishuAccountBot.acceptForwarded(body),
        learnChats: (from, chats) => feishuAccountBot.learnChats(from, chats),
        exportApp: () => feishu.exportPeerApp(),
        applyApp: (sync) => feishu.applyPeerApp(sync),
        exportInboundState: () => feishu.exportInboundState?.() ?? null,
        applyInboundState: (state) => feishu.applyInboundState?.(state),
      },
      routerConfigPeer: { applyRemoteConfig: (payload) => ledger.applyRemoteRouterConfig(payload) },
      routerDispatcher,
      routerLocalPort,
      resources: parts.resources.inspector,
      ...(parts.selfReload ? { selfReload: parts.selfReload } : {}),
      desktopWindow: options.desktopWindow,
      ...(options.folderPicker ? { folderPicker: options.folderPicker } : {}),
    });

    void quota.requestRefresh().catch((err: unknown) => log(`${LOG_PREFIX} 启动刷新额度出错：${err instanceof Error ? err.message : String(err)}`));
    let stopping: Promise<void> | undefined;
    return {
      paths,
      port: parts.ui.port,
      url: loginUrl(parts.ui.port, token),
      stop: () => (stopping ??= shutdown()),
    };
  } catch (error) {
    await shutdown();
    // A busy UI port becomes port_in_use so the shell prints a short hint instead of a stack.
    if ((error as NodeJS.ErrnoException).code === "EADDRINUSE" && typeof (error as { port?: unknown }).port === "number") {
      throw new StartupError("port_in_use", String((error as { port: number }).port), { cause: error });
    }
    throw error;
  }
}
