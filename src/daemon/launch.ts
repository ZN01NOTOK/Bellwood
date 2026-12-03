import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import {
  DriverError,
  ENV_HUB_SOCK,
  ENV_HUB_TOKEN,
  ENV_SESSION_OWNER_TAG,
  INHERIT_WORKER_CAPABILITIES,
  REVIEW_HOOKS_DIR,
  REVIEW_PRE_PUSH_HOOK,
  WORKER_BACKGROUND_HOLD_MAX_MS,
  buildReadonlyPolicy,
  buildReadonlyConnectorPolicy,
  dataDirReadScope,
  isAgentVendor,
  mcpPluginOwners,
  resolveOuterSandboxLaunchMode,
  resolveSessionCapabilities,
  reviewPushGuardEnv,
  taskGraphSkillCatalogEntry,
  vendorSpec,
  workerCapabilityPolicy,
  workerWriteScope,
} from "../shared/index.ts";
import type {
  AgentSessionRow,
  AgentVendor,
  CapabilityInventory,
  CapabilityPolicy,
  LaunchContext,
  LaunchFiles,
  Ledger,
  PersonaNote,
  PersonaUpdate,
  SessionCapabilities,
  SessionId,
  SessionRole,
  SessionTokens,
  VendorAvailabilityMap,
} from "../shared/index.ts";
import { VENDOR_DAEMONS } from "../vendors/daemon-registry.ts";
import { launchFingerprint } from "../shared/launch.ts";
import { normalizePathForComparison } from "./platform/win32/path-key.ts";
import { prepareSandboxRuntime, replacedEnv, writeLaunchNpxShim } from "./driver/sandbox-runtime.ts";
import { checkReadonlyWorkerSandbox, kernelReadonlySandboxAvailable, vendorNeedsOuterReadonlySandbox } from "./driver/kernel-readonly.ts";
import { dataDirDenyList, osSandboxAvailable, prepareOsSandboxForLaunch, toolLayerReadScope, type OsSandboxLaunchPrep } from "./driver/write-scope.ts";
import type { ReadonlyMcpCatalogService } from "./driver/mcp-annotations.ts";
import type { CapabilityInventoryService } from "./pm-capabilities/inventory.ts";
import { materializeMemorySnapshot, readPinnedMemorySnapshot } from "./memory/store.ts";
import type { MemoryEnvStore } from "./memory/env-store.ts";
import { pmMemoryDirPath, projectWorktreesDir, sessionLaunchDir } from "../shared/paths.ts";
import { agentSeatOf, launchVendorOf, type SeatRole } from "../shared/agent-seat.ts";
import { buildFingerprintPrompt, buildSystemPrompt, personaUpdateNote } from "./prompt.ts";
import { removeProductSkills, writeProductSkills } from "./task-graph-skill.ts";
import { makeSessionOwnerTag, writeExecutableFileAtomicSync } from "./platform/index.ts";
import type { SessionTmpStore } from "./session-tmp.ts";
import { createSideChatMemoryStore, type SideChatMemoryStore } from "./side-chat-memory.ts";
import { prepareRouterSandboxLaunch } from "./router/sandbox.ts";
import type { RouterTurnPurpose } from "./router/single-turn.ts";

export interface LaunchPreparerOptions {
  launchDir: string;
  dataDir: string;
  stateDir: string;
  /** Root of every PM's memory directory; defaults to `<stateDir>/pm-memory`. */
  pmMemoryDir?: string;
  /** Root of every Worker role's memory directory; defaults to `<stateDir>/role-memory`. */
  roleMemoryDir?: string;
  /** Per-owner private .env store (0600 files under state/pm-env and state/role-env). */
  memoryEnv?: Pick<MemoryEnvStore, "readMap">;
  homeDir?: string;
  osSandboxed?: boolean | (() => boolean);
  worktreesDir: string;
  protectedRoots?: () => readonly string[];
  getLaunchContext: (sessionId: SessionId) => LaunchContext;
  tokens: Pick<SessionTokens, "issue">;
  hubSock: string;
  hubBinDir: string;
  env?: NodeJS.ProcessEnv;
  basePath?: string | (() => string);
  vendorAvailability?: () => VendorAvailabilityMap;
  routerPurposeOf?: (sessionId: SessionId) => RouterTurnPurpose;
  capabilityPolicies?: Pick<Ledger, "getPmCapabilityPolicy" | "getRouterCapabilityPolicy">;
  capabilityInventory?: Pick<CapabilityInventoryService, "get">;
  readonlyMcpCatalog?: Pick<ReadonlyMcpCatalogService, "probeForLaunch">;
  workerPlatform?: NodeJS.Platform;
  prepareOsSandbox?: (input: OsSandboxLaunchPrep) => Promise<void>;
  sessionTmp: Pick<SessionTmpStore, "allocate">;
  sideChatMemory?: Pick<SideChatMemoryStore, "root" | "ensureRoot" | "allocate" | "get">;
  sessionTagNonce?: string;
  parentSessionTag?: string;
}

function realpathOr(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

function sessionRole(ctx: LaunchContext): SessionRole {
  if (ctx.role === "pm" || ctx.role === "worker") return ctx.role;
  throw new Error(`session ${ctx.sessionId} has role ${ctx.role}; only pm and worker sessions can be launched`);
}

function prepareRoleMemorySnapshot(input: {
  sessionId: SessionId;
  ctx: LaunchContext;
  pmMemoryDir: string;
  roleMemoryDir: string;
  sideChatMemory: Pick<SideChatMemoryStore, "allocate">;
}): { snapshotDir: string; seatRole: SeatRole } | null {
  const { sessionId, ctx, pmMemoryDir, roleMemoryDir, sideChatMemory } = input;
  const worker = ctx.worker;
  if (ctx.role !== "worker" || worker === null || worker.kind === "side_chat" || worker.roleId == null || worker.roleRevision == null) {
    return null;
  }
  const roleId = worker.roleId;
  const revision = worker.roleRevision;
  const alloc = sideChatMemory.allocate(sessionId);
  const reused = !alloc.created ? readPinnedMemorySnapshot(alloc.path, revision) : null;
  let resident: string;
  if (reused !== null) {
    resident = reused.resident;
  } else {
    resident = ctx.workerRole?.resident ?? "";
    materializeMemorySnapshot({ pmMemoryDir, roleMemoryDir }, { kind: "role", roleId }, alloc.path, {
      pinnedIndex: { text: resident, revision },
    });
  }
  return {
    snapshotDir: alloc.path,
    seatRole: {
      name: ctx.workerRole?.name ?? worker.roleName ?? `#${roleId}`,
      revision,
      snapshotDir: alloc.path,
      resident,
    },
  };
}

function ownerPrivateEnvOf(
  memoryEnv: LaunchPreparerOptions["memoryEnv"],
  role: SessionRole,
  ctx: LaunchContext,
): Record<string, string> {
  if (memoryEnv === undefined) return {};
  if (role === "pm") return memoryEnv.readMap({ kind: "pm", pmId: ctx.pm.id });
  if (role === "worker" && ctx.worker !== null && ctx.worker.kind !== "side_chat" && ctx.worker.roleId != null) {
    return memoryEnv.readMap({ kind: "role", roleId: ctx.worker.roleId });
  }
  return {};
}

async function sessionCapabilities(
  inventory: LaunchPreparerOptions["capabilityInventory"],
  vendor: string,
  readPolicy: () => CapabilityPolicy | undefined,
  projectDir: string | null,
): Promise<{ capabilities?: SessionCapabilities; capabilityFingerprint?: string; inventory?: CapabilityInventory }> {
  if (inventory === undefined || !isAgentVendor(vendor)) return {};
  const snapshot = await inventory.get({ projectDir });
  const policy = readPolicy();
  if (policy === undefined) return {};
  const capabilities = resolveSessionCapabilities(policy, snapshot, vendor) ?? undefined;
  const launch = capabilities === undefined ? undefined : VENDOR_DAEMONS[vendor].capabilityLaunch?.(capabilities);
  const external = inventoryFingerprint(snapshot, vendor);
  const capabilityFingerprint = external === undefined && launch === undefined ? undefined : hash([external, launch]);
  return { capabilities, capabilityFingerprint, inventory: snapshot };
}

const inventoryFingerprints = new WeakMap<CapabilityInventory, Map<AgentVendor, string | undefined>>();

function hash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function inventoryFingerprint(snapshot: CapabilityInventory, vendor: AgentVendor): string | undefined {
  let cached = inventoryFingerprints.get(snapshot);
  if (cached === undefined) {
    cached = new Map();
    inventoryFingerprints.set(snapshot, cached);
  }
  if (cached.has(vendor)) return cached.get(vendor);
  const items = snapshot.items
    .filter((item) => item.vendors.includes(vendor))
    .map((item) => [item.key, item.skillDirs?.[vendor] ?? item.dir, item.plugins?.[vendor], item.description]);
  const fingerprint = items.length === 0 ? undefined : hash(items);
  cached.set(vendor, fingerprint);
  return fingerprint;
}

function agentCapabilityReader(options: LaunchPreparerOptions, vendor: AgentVendor | null, ctx: LaunchContext) {
  const { capabilityInventory, capabilityPolicies } = options;
  if (capabilityInventory === undefined || capabilityPolicies === undefined || vendor === null) return undefined;
  const pmId = ctx.pm.id;
  const worker = ctx.role === "worker" ? ctx.workerCapabilities ?? INHERIT_WORKER_CAPABILITIES : null;
  const projectDir = ctx.project?.mainFolder.trim() || null;
  return () => sessionCapabilities(capabilityInventory, vendor, () => {
    const project = capabilityPolicies.getPmCapabilityPolicy(pmId);
    return worker === null ? project : workerCapabilityPolicy(project, worker);
  }, projectDir);
}

async function prepareRouterLaunch(
  options: LaunchPreparerOptions,
  session: AgentSessionRow,
  env: {
    basePath: string;
    homeDir: string;
    prepareOsSandbox: (input: OsSandboxLaunchPrep) => Promise<void>;
    tmpDir: string;
    sideChatMemoryRoot: string;
    ownerTag: string;
    ownerEnv: string;
  },
): Promise<LaunchFiles> {
  const { launchDir, dataDir, stateDir } = options;
  const { capabilities } = await sessionCapabilities(options.capabilityInventory, session.vendor, () => options.capabilityPolicies?.getRouterCapabilityPolicy(), null);
  const files = prepareRouterSandboxLaunch(session, {
    launchDir,
    dataDir,
    stateDir,
    protectedRoots: options.protectedRoots?.(),
    homeDir: env.homeDir,
    ...(options.env ? { env: options.env } : {}),
    ...(options.workerPlatform ? { platform: options.workerPlatform } : {}),
    osSandboxed: options.osSandboxed,
    tokens: options.tokens,
    hubSock: options.hubSock,
    hubBinDir: options.hubBinDir,
    basePath: env.basePath,
    vendorAvailability: options.vendorAvailability?.(),
    purpose: options.routerPurposeOf?.(session.id) ?? "dispatch",
    tmpDir: env.tmpDir,
    sideChatMemoryRoot: env.sideChatMemoryRoot,
    ownerTag: env.ownerTag,
    ownerEnv: env.ownerEnv,
    ...(capabilities === undefined ? {} : { capabilities }),
  });
  await env.prepareOsSandbox({ dataDir, stateDir, writeScope: files.writeScope ?? null, readonly: files.readonly });
  return files;
}

/** Launch files are rewritten on every start so they always match the current settings. */
export function createLaunchPreparer(options: LaunchPreparerOptions): (session: AgentSessionRow) => Promise<LaunchFiles> {
  const { launchDir, dataDir, stateDir, worktreesDir, getLaunchContext, tokens, hubSock, hubBinDir } = options;
  const resolveBasePath = () =>
    typeof options.basePath === "function"
      ? options.basePath()
      : (options.basePath ?? process.env.PATH ?? process.env.Path ?? "");
  const homeDir = realpathOr(options.homeDir ?? homedir());
  const prepareOsSandbox =
    options.prepareOsSandbox ??
    ((input: OsSandboxLaunchPrep) => prepareOsSandboxForLaunch(input, undefined, { env: options.env }));
  const tagNonce = options.sessionTagNonce ?? randomBytes(6).toString("hex");
  let fallbackSideChatMemory: SideChatMemoryStore | undefined;
  const resolveSideChatMemory = (): Pick<SideChatMemoryStore, "root" | "ensureRoot" | "allocate" | "get"> => {
    if (options.sideChatMemory !== undefined) return options.sideChatMemory;
    if (fallbackSideChatMemory === undefined) {
      fallbackSideChatMemory = createSideChatMemoryStore({ ledgerFile: join(realpathOr(stateDir), "side-chat-memory.json") });
    }
    return fallbackSideChatMemory;
  };
  return async (session) => {
    const basePath = resolveBasePath();
    const ownerTag = `s${session.id}:${tagNonce}`;
    const ownerEnv = makeSessionOwnerTag(session.id, tagNonce, options.parentSessionTag ?? process.env[ENV_SESSION_OWNER_TAG]);
    if (session.role === "assistant") {
      options.sideChatMemory?.ensureRoot();
      const tmpDir = options.sessionTmp.allocate(session.id);
      return prepareRouterLaunch(options, session, {
        basePath,
        homeDir,
        prepareOsSandbox,
        tmpDir,
        sideChatMemoryRoot: resolveSideChatMemory().root,
        ownerTag,
        ownerEnv,
      });
    }
    const osSandboxed = typeof options.osSandboxed === "function" ? options.osSandboxed() : (options.osSandboxed ?? osSandboxAvailable());
    const ctx = getLaunchContext(session.id);
    const role = sessionRole(ctx);
    if (ctx.project !== null) mkdirSync(projectWorktreesDir(worktreesDir, ctx.project.id), { recursive: true });
    const stateRoot = dirname(launchDir);
    mkdirSync(stateRoot, { recursive: true, mode: 0o700 });
    const dir = sessionLaunchDir(join(realpathSync.native(stateRoot), basename(launchDir)), session.id);
    const readonly = role === "worker" && ctx.worker !== null && ctx.worker.readonly;
    const extraRoots = options.protectedRoots?.();
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const realDir = realpathSync.native(dir);
    if (normalizePathForComparison(realDir) !== normalizePathForComparison(dir)) throw new Error("Unexpected symlink in session launch directory");
    const pmMemoryRoot = options.pmMemoryDir ?? join(stateDir, "pm-memory");
    const roleMemoryRoot = options.roleMemoryDir ?? join(stateDir, "role-memory");
    const isSideChat = ctx.worker?.kind === "side_chat";
    const promptFile = join(realDir, "prompt.md");
    const vendor = isAgentVendor(session.vendor) ? session.vendor : null;
    if (isSideChat) {
      if (!vendor || !readonly || ctx.worker?.workspace !== "main" || ctx.outerSandboxApproval) throw new DriverError("spawn_failed", "Invalid side chat isolation");
      const sandbox = checkReadonlyWorkerSandbox({ vendor, platform: options.workerPlatform, osSandboxed,
        readonlyKernelSandboxed: kernelReadonlySandboxAvailable(options.workerPlatform, { available: osSandboxed }) });
      if (!sandbox.ok) throw new DriverError(sandbox.code, sandbox.message, vendor);
    }
    const sideChatMemory = resolveSideChatMemory();
    // Side chats and role Workers read frozen snapshots outside <dataDir>/state so state/ remains one static denied directory.
    const sideChatAlloc = isSideChat ? sideChatMemory.allocate(session.id) : null;
    const sideChatMemoryDir = sideChatAlloc?.path;
    const sideChatSnapshotReady = sideChatAlloc !== null && !sideChatAlloc.created && existsSync(promptFile);
    if (sideChatMemoryDir !== undefined && !sideChatSnapshotReady) {
      materializeMemorySnapshot({ pmMemoryDir: pmMemoryRoot }, { kind: "pm", pmId: ctx.pm.id }, sideChatMemoryDir);
    }
    const roleSnapshot = prepareRoleMemorySnapshot({
      sessionId: session.id,
      ctx,
      pmMemoryDir: pmMemoryRoot,
      roleMemoryDir: roleMemoryRoot,
      sideChatMemory,
    });
    const isolatedMemoryDir = sideChatMemoryDir ?? roleSnapshot?.snapshotDir;
    if (role === "worker" && isolatedMemoryDir === undefined) options.sideChatMemory?.ensureRoot();
    const seat = agentSeatOf(ctx, sideChatMemoryDir ?? pmMemoryDirPath(pmMemoryRoot, ctx.pm.id), roleSnapshot?.seatRole ?? null);
    const promptVendor = launchVendorOf(ctx);
    const promptEnv = { cwd: session.cwd, ...(role === "pm" ? { launchDir: dir } : {}) };
    const prompt = buildSystemPrompt(seat, promptVendor, promptEnv);
    const sessionReadable = { launchDir: realDir, extraReadable: [session.cwd, ...session.addDirs].map(realpathOr) };
    const dataDirScope = readonly ? dataDirReadScope({ dataDir, ...sessionReadable }) : undefined;
    const readCapabilities = agentCapabilityReader(options, vendor, ctx);
    const { capabilities, capabilityFingerprint, inventory } = (await readCapabilities?.()) ?? {};
    const readonlyPolicy =
      dataDirScope === undefined
        ? undefined
        : buildReadonlyPolicy({
            homeDir,
            stateDir,
            ...(options.env ? { env: options.env } : {}),
            ...(extraRoots && extraRoots.length > 0 ? { protectedRoots: [dataDir, ...extraRoots] } : {}),
            dataDirScope,
            dataDirDenied: dataDirDenyList(toolLayerReadScope(dataDirScope, sessionReadable.launchDir)),
            isolatedReadDir:
              isolatedMemoryDir === undefined
                ? { root: sideChatMemory.root }
                : { root: sideChatMemory.root, allow: isolatedMemoryDir },
          });
    const tmpDir = role === "worker" ? options.sessionTmp.allocate(session.id) : undefined;
    const readConnectors = async (caps?: SessionCapabilities, snapshot?: CapabilityInventory) => {
      if (!readonlyPolicy || !vendor) return undefined;
      const workerMode = ctx.workerCapabilities?.mode ?? "inherit";
      const servers = caps?.allow.mcp ?? snapshot?.items
        .filter((item) => item.kind === "mcp" && item.vendors.includes(vendor)).map((item) => item.name) ?? [];
      const connectors = buildReadonlyConnectorPolicy({ workerMode, capabilities: caps });
      const pluginOf = snapshot ? mcpPluginOwners(snapshot, vendor) : {};
      if (Object.keys(pluginOf).length > 0) connectors.pluginOf = pluginOf;
      if (workerMode !== "none" && servers.length && VENDOR_DAEMONS[vendor].probeReadonlyMcp) {
        connectors.catalog = await options.readonlyMcpCatalog?.probeForLaunch({
          vendor, homeDir, tmpDir, cwd: session.cwd, env: { ...(options.env ?? process.env), PATH: basePath },
          servers, policy: { ...readonlyPolicy, connectors },
        }) ?? Object.fromEntries(servers.map((name) => [name, { probed: false, tools: {} }]));
      }
      return connectors;
    };
    const connectors = await readConnectors(capabilities, inventory);
    if (readonlyPolicy && connectors) readonlyPolicy.connectors = connectors;
    const getOuterMode = (latest: LaunchContext, caps?: SessionCapabilities, scanned?: CapabilityInventory) => {
      const approval = latest.outerSandboxApproval ?? null;
      if (approval === null) return "enforced";
      if (vendor === null || latest.worker === null || approval.workerId !== latest.worker.id) throw new DriverError("spawn_failed", "沙箱批准与 Worker 不匹配");
      const mode = resolveOuterSandboxLaunchMode({
        vendor, platform: options.workerPlatform ?? process.platform, workerStatus: latest.worker.status,
        readonly: latest.worker.readonly, approval, sessionCapabilities: caps, inventory: scanned,
      });
      if (mode.mode === "block") throw new DriverError("spawn_failed", mode.reason);
      return mode.mode;
    };
    const outerSandbox = ctx.outerSandboxApproval == null ? "enforced" : getOuterMode(getLaunchContext(session.id), capabilities, inventory);
    const nativeReadonly = readonlyPolicy !== undefined && vendor !== null && vendorSpec(vendor).capabilities.readonly === "settings";
    const buildVendorFiles = vendor === null ? undefined : VENDOR_DAEMONS[vendor].launchFiles;
    const vendorInput = {
      role,
      readonly: nativeReadonly ? { policy: readonlyPolicy, denyWrite: [session.cwd, ...session.addDirs].map(realpathOr) } : undefined,
      hubSock,
      stateDir,
      osSandboxed: outerSandbox === "enforced" && osSandboxed,
      platform: options.workerPlatform ?? process.platform,
    };
    const vendorFiles = buildVendorFiles?.({ ...vendorInput, capabilities });
    const settings = vendorFiles?.settings;
    const baseSettings = settings !== undefined && capabilities !== undefined
      ? buildVendorFiles?.(vendorInput)?.settings
      : settings;
    if (!sideChatSnapshotReady) writeFileSync(promptFile, prompt, { mode: 0o600 });
    let settingsFile: string | undefined;
    if (settings !== undefined) {
      settingsFile = join(dir, "settings.json");
      writeFileSync(settingsFile, settings, { mode: 0o600 });
    }
    let skillsDir: string | undefined;
    if (role === "pm") skillsDir = writeProductSkills(dir);
    else removeProductSkills(dir);
    // Hooks live in the launch dir so Workers can execute them (git needs to) but cannot modify them.
    let reviewEnv: Record<string, string> = {};
    if (role === "worker" && ctx.worker?.review !== undefined) {
      const hooksDir = join(dir, REVIEW_HOOKS_DIR);
      mkdirSync(hooksDir, { recursive: true, mode: 0o700 });
      const hook = join(hooksDir, "pre-push");
      writeExecutableFileAtomicSync(hook, REVIEW_PRE_PUSH_HOOK, { mode: 0o755 });
      reviewEnv = reviewPushGuardEnv(hooksDir, process.env);
    }
    const writeScope = nativeReadonly
      ? null
      : workerWriteScope({
          role,
          dataDir,
          ...(extraRoots && extraRoots.length > 0 ? { protectedRoots: extraRoots } : {}),
          deniedRoots: [sideChatMemory.root],
          ...(isolatedMemoryDir === undefined ? {} : { isolatedReadDir: { root: sideChatMemory.root, allow: isolatedMemoryDir } }),
          cwd: session.cwd,
          addDirs: sessionReadable.extraReadable,
          launchDir: sessionReadable.launchDir,
        });
    if (outerSandbox === "enforced") await prepareOsSandbox({ dataDir, stateDir, writeScope, readonly: readonlyPolicy });
    const env = options.env ?? process.env;
    const platform = options.workerPlatform ?? process.platform;
    const hasOuterSandbox = vendorInput.osSandboxed && (!readonly || (vendor && vendorNeedsOuterReadonlySandbox(vendor, platform)));
    const launchBinDir = tmpDir && hasOuterSandbox ? join(dir, "bin") : undefined;
    let runtimeEnv: Readonly<Record<string, string>> = {};
    if (launchBinDir && tmpDir) {
      const bounds = {
        protectedRoots: [dataDir, sideChatMemory.root, ...extraRoots ?? []],
        secretPaths: (readonlyPolicy ?? buildReadonlyPolicy({ homeDir, stateDir, env })).secretPaths,
      };
      runtimeEnv = prepareSandboxRuntime({ mode: readonly ? "worker_readonly" : "worker_normal", platform, tmpDir,
        homeDir, launchBinDir, env, outerOsSandboxed: true, ...bounds }).env;
      writeLaunchNpxShim({ launchBinDir, homeDir, platform, ...bounds, injected: runtimeEnv, inherited: replacedEnv(env, runtimeEnv, platform),
        ...(readonly ? { isolatedCache: join(tmpDir, "npm-cache") } : {}) });
    }
    const ownerPrivateEnv = ownerPrivateEnvOf(options.memoryEnv, role, ctx);
    const ownerEnvHash =
      Object.keys(ownerPrivateEnv).length === 0
        ? undefined
        : hash(Object.entries(ownerPrivateEnv).sort(([a], [b]) => a.localeCompare(b)));
    return {
      promptFile,
      ...(settingsFile === undefined ? {} : { settingsFile }),
      ...(skillsDir === undefined ? {} : { skillsDir }),
      ownerTag,
      env: {
        ...ownerPrivateEnv,
        [ENV_HUB_TOKEN]: tokens.issue(session.id),
        [ENV_HUB_SOCK]: hubSock,
        [ENV_SESSION_OWNER_TAG]: ownerEnv,
        PATH: [launchBinDir, hubBinDir, basePath].filter(Boolean).join(delimiter),
        ...runtimeEnv,
        ...(tmpDir === undefined ? {} : { TMPDIR: tmpDir, TEMP: tmpDir, TMP: tmpDir }),
        ...vendorFiles?.env,
        ...reviewEnv,
      },
      fingerprint: launchFingerprint({
        prompt: buildFingerprintPrompt(seat, promptVendor, promptEnv),
        settings: baseSettings ?? "",
        readonly: readonlyPolicy,
        ...(skillsDir === undefined ? {} : { skills: taskGraphSkillCatalogEntry() }),
        ...(ownerEnvHash === undefined ? {} : { envHash: ownerEnvHash }),
      }),
      personaRevision: role === "pm" ? ctx.pm.personaRevision : undefined,
      ...(writeScope === null ? {} : { writeScope }),
      ...(outerSandbox === "vendor_only" ? { outerSandbox } : {}),
      ...(readonlyPolicy === undefined
        ? tmpDir === undefined ? {} : { tmpDir }
        : { readonly: readonlyPolicy, tmpDir: tmpDir ?? options.sessionTmp.allocate(session.id) }),
      ...(capabilities === undefined ? {} : { capabilities }),
      ...(readCapabilities === undefined ? {} : {
        capabilityCheck: {
          fingerprint: connectors ? hash([capabilityFingerprint, connectors]) : capabilityFingerprint,
          currentFingerprint: async () => {
            const current = await readCapabilities();
            if (outerSandbox === "vendor_only") getOuterMode(getLaunchContext(session.id), current.capabilities, current.inventory);
            return connectors ? hash([current.capabilityFingerprint, await readConnectors(current.capabilities, current.inventory)]) : current.capabilityFingerprint;
          },
        },
      }),
      // The Worker background hold is shorter than the PM's wait so the PM is not left waiting.
      ...(role === "worker" ? { backgroundHoldMaxMs: WORKER_BACKGROUND_HOLD_MAX_MS } : {}),
    };
  };
}

export function createPersonaNoter(
  personaUpdate: (sessionId: SessionId, sinceRevision: number) => PersonaUpdate | null,
): (sessionId: SessionId, sinceRevision: number) => PersonaNote | null {
  return (sessionId, sinceRevision) => {
    const update = personaUpdate(sessionId, sinceRevision);
    if (update === null || update.revision === sinceRevision) return null;
    return { revision: update.revision, note: personaUpdateNote(update) };
  };
}
