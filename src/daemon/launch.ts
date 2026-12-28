import { createHash, randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readlinkSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, parse, sep } from "node:path";
import {
  DriverError,
  ENV_HUB_SOCK,
  ENV_HUB_TOKEN,
  ENV_SESSION_OWNER_TAG,
  INHERIT_WORKER_CAPABILITIES,
  PM_AUTO_COMPACT_WINDOW,
  READONLY_PRE_PUSH_HOOK,
  REVIEW_HOOKS_DIR,
  REVIEW_PRE_PUSH_HOOK,
  WORKER_BACKGROUND_HOLD_MAX_MS,
  buildReadonlyPolicy,
  buildReadonlyConnectorPolicy,
  dataDirReadScope,
  defaultCapabilityPolicy,
  isAgentVendor,
  mcpPluginOwners,
  productSkillsCatalogEntry,
  protectedRootsOf,
  resolveOuterSandboxLaunchMode,
  resolveSessionCapabilities,
  reviewPushGuardEnv,
  scopeAllowsWrite,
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
  DriverOptions,
  Ledger,
  PersonaNote,
  PersonaUpdate,
  SessionCapabilities,
  SessionId,
  SessionRole,
  SessionTokens,
  VendorAvailabilityMap,
  WorkerOuterSandboxMode,
  WriteBounds,
  WriteScope,
} from "../shared/index.ts";
import { VENDOR_DAEMONS } from "../vendors/daemon-registry.ts";
import { launchFingerprint } from "../shared/launch.ts";
import { isPathInsideOrEqual, normalizePathForComparison, stripExtendedLengthPrefix } from "./platform/win32/path-key.ts";
import { prepareSandboxRuntime, replacedEnv, writeLaunchNpxShim } from "./driver/sandbox-runtime.ts";
import { checkReadonlyWorkerSandbox, kernelReadonlySandboxAvailable, vendorNeedsOuterReadonlySandbox } from "./driver/kernel-readonly.ts";
import {
  getWin32MxcSupportStatus,
  osSandboxAvailable,
  prepareOsSandboxForLaunch,
  type OsSandboxLaunchPrep,
} from "./driver/write-scope.ts";
import type { ReadonlyMcpCatalogService } from "./driver/mcp-annotations.ts";
import type { CapabilityInventoryService } from "./pm-capabilities/inventory.ts";
import { materializeMemorySnapshot, readPinnedMemorySnapshot } from "./memory/store.ts";
import { isSafeSubdir, resolveSafeOwnerDir, scanTreeInRealDir } from "./memory/fs-helpers.ts";
import type { MemoryEnvStore } from "./memory/env-store.ts";
import { pmMemoryDirPath, projectWorktreesDir, sessionLaunchDir } from "../shared/paths.ts";
import { agentSeatOf, launchVendorOf, type SeatRole } from "../shared/agent-seat.ts";
import {
  buildFingerprintPrompt,
  buildSystemPrompt,
  formatMemoryListing,
  deriveCapabilitiesBoundary,
  deriveSandboxBoundary,
  personaUpdateNote,
  type RuntimeEnvironmentBoundary,
  type SystemPromptEnv,
} from "./prompt.ts";
import { removeProductSkills, writeProductSkills } from "./task-graph-skill.ts";
import { makeSessionOwnerTag, writeExecutableFileAtomicSync, type Win32MxcSupportStatus } from "./platform/index.ts";
import type { SessionTmpStore } from "./session-tmp.ts";
import { createSideChatMemoryStore, type SideChatMemoryStore } from "./side-chat-memory.ts";
import { prepareRouterSandboxLaunch } from "./router/sandbox.ts";
import type { RouterTurnPurpose } from "./router/single-turn.ts";

export interface LaunchPreparerOptions {
  launchDir: string;
  dataDir: string;
  stateDir: string;
  sideChatHomeDir?: string;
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
  onWin32FusaFallback?: (status: Win32MxcSupportStatus) => void;
  sessionTmp: Pick<SessionTmpStore, "allocate">;
  sideChatMemory?: Pick<SideChatMemoryStore, "root" | "ensureRoot" | "allocate" | "get">;
  sessionTagNonce?: string;
  parentSessionTag?: string;
}

const MAX_SYMLINK_HOPS = 40;
const MAX_PATH_SEGMENTS = 1024;
const WORKER_DENIED_DATA_SUBDIRS = ["run", "backups", "pm-home", "pm-notes", "sent-files"] as const;

interface ResolvedPath {
  path: string;
  unresolvable: boolean;
}

function expandLeadingHome(rawPath: string, homeDir?: string): string {
  if (!homeDir) return rawPath;
  if (rawPath === "~") return homeDir;
  if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) return join(homeDir, rawPath.slice(2));
  return rawPath;
}

function splitPath(rawPath: string): { root: string; segments: string[] } {
  const clean = stripExtendedLengthPrefix(rawPath);
  const root = parse(clean).root;
  const sepRe = process.platform === "win32" ? /[\\/]+/ : /\/+/;
  const segments = clean.slice(root.length).split(sepRe).filter((s) => s.length > 0);
  return { root, segments };
}

function resolveCanonicalPath(
  rawPath: string,
  options?: { baseDir?: string; homeDir?: string },
): ResolvedPath {
  const trimmed = rawPath.trim();
  if (trimmed === "") return { path: rawPath, unresolvable: false };
  const expanded = stripExtendedLengthPrefix(expandLeadingHome(trimmed, options?.homeDir));
  const anchored =
    !isAbsolute(expanded) && options?.baseDir
      ? `${stripExtendedLengthPrefix(options.baseDir).replace(/[\\/]+$/, "")}${sep}${expanded}`
      : expanded;
  try {
    return { path: realpathSync(anchored), unresolvable: false };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ELOOP") return { path: rawPath, unresolvable: true };
  }
  const { root, segments } = splitPath(anchored);
  let current = root;
  const stack = segments.reverse();
  let hops = 0;
  let missingDepth = 0;
  while (stack.length > 0) {
    const seg = stack.pop()!;
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (missingDepth > 0) {
        current = dirname(current);
        missingDepth--;
      } else {
        current = current === "" ? ".." : dirname(current);
      }
      continue;
    }
    if (missingDepth > 0) {
      current = current === "" ? seg : join(current, seg);
      missingDepth++;
      continue;
    }
    const candidate = current === "" ? seg : join(current, seg);
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(candidate);
    } catch {
      if (current !== "") {
        try {
          current = realpathSync(current);
        } catch {
        }
      }
      current = current === "" ? seg : join(current, seg);
      missingDepth = 1;
      continue;
    }
    if (st.isSymbolicLink()) {
      hops++;
      if (hops > MAX_SYMLINK_HOPS) return { path: rawPath, unresolvable: true };
      let linkTarget: string;
      try {
        linkTarget = stripExtendedLengthPrefix(readlinkSync(candidate));
      } catch {
        return { path: rawPath, unresolvable: true };
      }
      const target = splitPath(linkTarget);
      if (target.segments.length + stack.length > MAX_PATH_SEGMENTS) return { path: rawPath, unresolvable: true };
      if (target.root !== "") {
        // Drive-root-relative Windows symlink targets (\foo) stay on the current drive.
        current =
          process.platform === "win32" && /^[\\/]$/.test(target.root) && /^[A-Za-z]:[\\/]/.test(current)
            ? parse(current).root
            : target.root;
      }
      for (let i = target.segments.length - 1; i >= 0; i--) stack.push(target.segments[i]!);
      continue;
    }
    current = candidate;
  }
  if (missingDepth === 0 && current !== "") {
    try {
      current = realpathSync(current);
    } catch {
    }
  }
  return { path: current || rawPath, unresolvable: false };
}

function realpathOr(path: string): string {
  return resolveCanonicalPath(path).path;
}

// External addDirs must never punch read holes into <dataDir>/state or internal data subdirs.
function workerExtraReadable(cwd: string, dataDir: string, stateDir: string, homeDir: string): string[] {
  const resolved = resolveCanonicalPath(cwd, { homeDir });
  if (resolved.unresolvable) return [];
  const realDataDir = realpathOr(dataDir);
  const realStateDir = realpathOr(stateDir);
  const blockedRoots = [
    stateDir,
    realStateDir,
    ...WORKER_DENIED_DATA_SUBDIRS.flatMap((sub) => [join(dataDir, sub), join(realDataDir, sub)]),
  ];
  if (blockedRoots.some((root) => isPathInsideOrEqual(root, cwd) || isPathInsideOrEqual(root, resolved.path))) {
    return [];
  }
  return [resolved.path];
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
      sharedFromPmId: ctx.pm.id,
    });
  }
  return {
    snapshotDir: alloc.path,
    seatRole: {
      name: ctx.workerRole?.name ?? worker.roleName ?? `#${roleId}`,
      revision,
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
  readPolicy: (snapshot: CapabilityInventory) => CapabilityPolicy | undefined,
  projectDir: string | null,
): Promise<{ capabilities?: SessionCapabilities; capabilityFingerprint?: string; inventory?: CapabilityInventory }> {
  if (inventory === undefined || !isAgentVendor(vendor)) return {};
  const snapshot = await inventory.get({ projectDir });
  const policy = readPolicy(snapshot);
  if (policy === undefined) return {};
  const capabilityLaunch = VENDOR_DAEMONS[vendor].capabilityLaunch;
  const capabilities = capabilityLaunch === undefined ? undefined : resolveSessionCapabilities(policy, snapshot, vendor) ?? undefined;
  const launch = capabilityLaunch === undefined || capabilities === undefined ? undefined : capabilityLaunch(capabilities);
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
  return () => sessionCapabilities(capabilityInventory, vendor, (snapshot) => {
    const project = capabilityPolicies.getPmCapabilityPolicy(pmId);
    return worker === null ? project : workerCapabilityPolicy(project, worker, snapshot, vendor);
  }, projectDir);
}

async function prepareRouterLaunch(
  options: LaunchPreparerOptions,
  session: AgentSessionRow,
  env: {
    basePath: string;
    tmpDir: string;
    ownerTag: string;
    ownerEnv: string;
  },
): Promise<LaunchFiles> {
  const { launchDir, stateDir } = options;
  const purpose = options.routerPurposeOf?.(session.id) ?? "dispatch";
  const { capabilities } = await sessionCapabilities(
    options.capabilityInventory,
    session.vendor,
    () => (purpose === "catalog" ? defaultCapabilityPolicy("router") : options.capabilityPolicies?.getRouterCapabilityPolicy()),
    null,
  );
  return prepareRouterSandboxLaunch(session, {
    launchDir,
    stateDir,
    ...(options.workerPlatform ? { platform: options.workerPlatform } : {}),
    tokens: options.tokens,
    hubSock: options.hubSock,
    hubBinDir: options.hubBinDir,
    basePath: env.basePath,
    vendorAvailability: options.vendorAvailability?.(),
    purpose,
    tmpDir: env.tmpDir,
    ownerTag: env.ownerTag,
    ownerEnv: env.ownerEnv,
    ...(capabilities === undefined ? {} : { capabilities }),
  });
}

function canonicalWriteBounds(scope: WriteScope, homeDir?: string): WriteBounds {
  const expandList = (list: readonly string[] | undefined): string[] => {
    if (!list || list.length === 0) return [];
    const out: string[] = [];
    for (const item of list) {
      out.push(item);
      const real = resolveCanonicalPath(item, { homeDir }).path;
      if (real !== item) out.push(real);
    }
    return out;
  };
  return {
    dataDir: resolveCanonicalPath(scope.dataDir, { homeDir }).path,
    protectedRoots: expandList(protectedRootsOf(scope)),
    ...(scope.deniedRoots && scope.deniedRoots.length > 0 ? { deniedRoots: expandList(scope.deniedRoots) } : {}),
    writableDirs: expandList(scope.writableDirs),
  };
}

function effectiveWritableAddDirs(
  session: Pick<AgentSessionRow, "cwd" | "addDirs">,
  writeScope: WriteScope | null,
  review: boolean,
  homeDir?: string,
): string[] {
  if (review) return [];
  const resolvedCwd = resolveCanonicalPath(session.cwd, { homeDir });
  const seen = new Set<string>([
    normalizePathForComparison(session.cwd),
    normalizePathForComparison(resolvedCwd.path),
  ]);
  const bounds = writeScope === null ? null : canonicalWriteBounds(writeScope, homeDir);
  const dirs: string[] = [];
  for (const dir of session.addDirs) {
    if (dir.trim() === "") continue;
    const resolved = resolveCanonicalPath(dir, { baseDir: session.cwd, homeDir });
    if (resolved.unresolvable) continue;
    const key = normalizePathForComparison(resolved.path);
    if (seen.has(key)) continue;
    if (
      writeScope !== null &&
      bounds !== null &&
      !(
        scopeAllowsWrite(writeScope, dir, session.cwd, homeDir) &&
        scopeAllowsWrite(bounds, resolved.path, resolvedCwd.path, homeDir)
      )
    ) {
      continue;
    }
    seen.add(key);
    dirs.push(dir);
  }
  return dirs;
}

function deriveLaunchRuntimeBoundary(input: {
  ctx: LaunchContext;
  session: Pick<AgentSessionRow, "cwd" | "addDirs">;
  vendor: AgentVendor;
  platform: NodeJS.Platform;
  osSandboxed: boolean;
  readonlyKernelSandboxed: boolean;
  outerSandbox: WorkerOuterSandboxMode;
  writeScope: WriteScope | null;
  homeDir?: string;
  projectPolicy?: CapabilityPolicy;
  inventory?: CapabilityInventory;
}): RuntimeEnvironmentBoundary {
  const { ctx, session, vendor, platform, osSandboxed, readonlyKernelSandboxed, outerSandbox, writeScope, homeDir, projectPolicy, inventory } = input;
  const readonly = ctx.worker?.readonly === true;
  const review = ctx.worker?.review !== undefined;
  const sandbox = deriveSandboxBoundary({ vendor, platform, readonly, osSandboxed, readonlyKernelSandboxed, outerSandbox });
  const capabilities = deriveCapabilitiesBoundary(ctx.workerCapabilities ?? INHERIT_WORKER_CAPABILITIES, projectPolicy, inventory, vendor);
  if (ctx.worker?.kind === "side_chat") return { sandbox, capabilities };
  return {
    workspace: {
      kind:
        ctx.worker?.workspace === "worktree"
          ? review
            ? "review"
            : ctx.worker.branch === null && readonly
              ? "detached_readonly"
              : "worktree"
          : "main",
      cwd: session.cwd,
      mainFolder: ctx.project?.mainFolder ?? null,
      writableAddDirs: readonly ? [] : effectiveWritableAddDirs(session, writeScope, review, homeDir),
    },
    sandbox,
    capabilities,
  };
}

// Hooks live in the launch dir so Workers can execute them (git needs to) but cannot modify them.
function writePushGuardHook(dir: string, script: string): Record<string, string> {
  const hooksDir = join(dir, REVIEW_HOOKS_DIR);
  mkdirSync(hooksDir, { recursive: true, mode: 0o700 });
  writeExecutableFileAtomicSync(join(hooksDir, "pre-push"), script, { mode: 0o755 });
  return reviewPushGuardEnv(hooksDir, process.env);
}

function assertReviewLaunch(ctx: LaunchContext, osSandboxed: boolean, platform: NodeJS.Platform, kernelReadonly: boolean) {
  const worker = ctx.worker;
  if (!worker?.review?.independent) return;
  if (!worker.readonly || !worker.review.snapshot || !ctx.reviewWorkspace || ctx.outerSandboxApproval || !osSandboxed || (platform === "win32" && !kernelReadonly)) {
    throw new DriverError("spawn_failed", "缺少独立审查的检出记录或只读沙箱");
  }
}

function launchMemoryListing(
  seat: ReturnType<typeof agentSeatOf>,
  isolatedDir: string | undefined,
  pmMemoryDir: string,
  previous: LaunchFiles["memoryListing"],
): LaunchFiles["memoryListing"] {
  const dir = seat.kind === "pm" ? seat.memory.dir : isolatedDir;
  if (!dir) return undefined;
  if (previous?.dir === dir) return previous;
  try {
    const realDir = seat.kind === "pm"
      ? resolveSafeOwnerDir({ pmMemoryDir }, { kind: "pm", pmId: seat.pm.id }, { create: false })
      : dir;
    const scan = { truncated: false };
    const items = realDir && isSafeSubdir(realDir) ? scanTreeInRealDir(realDir, 1, scan) : [];
    return { dir, text: formatMemoryListing(items.filter((item) => !item.isDir).map((item) => item.path), scan.truncated) };
  } catch {
    return { dir, text: "" };
  }
}

/** Launch files are rewritten on every start so they always match the current settings. */
export function createLaunchPreparer(options: LaunchPreparerOptions): DriverOptions["prepareLaunch"] {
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
  return async (session, previousListing) => {
    const basePath = resolveBasePath();
    const ownerTag = `s${session.id}:${tagNonce}`;
    const ownerEnv = makeSessionOwnerTag(session.id, tagNonce, options.parentSessionTag ?? process.env[ENV_SESSION_OWNER_TAG]);
    if (session.role === "assistant") {
      const tmpDir = options.sessionTmp.allocate(session.id);
      return prepareRouterLaunch(options, session, {
        basePath,
        tmpDir,
        ownerTag,
        ownerEnv,
      });
    }
    const osSandboxed = typeof options.osSandboxed === "function" ? options.osSandboxed() : (options.osSandboxed ?? osSandboxAvailable());
    const platform = options.workerPlatform ?? process.platform;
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
    if (isSideChat && ctx.project === null) mkdirSync(options.sideChatHomeDir ?? join(dataDir, "side-chat-home"), { recursive: true, mode: 0o700 });
    const promptFile = join(realDir, "prompt.md");
    const vendor = isAgentVendor(session.vendor) ? session.vendor : null;
    const readonlyKernelSandboxed = readonly ? kernelReadonlySandboxAvailable(platform, { available: osSandboxed }) : false;
    assertReviewLaunch(ctx, osSandboxed, platform, readonlyKernelSandboxed);
    if (readonly && platform === "win32" && osSandboxed && !readonlyKernelSandboxed) {
      options.onWin32FusaFallback?.(getWin32MxcSupportStatus());
    }
    if (isSideChat) {
      if (!vendor || !readonly || ctx.worker?.workspace !== "main" || ctx.outerSandboxApproval) throw new DriverError("spawn_failed", "Invalid side chat isolation");
      const sandbox = checkReadonlyWorkerSandbox({ vendor, platform, osSandboxed, readonlyKernelSandboxed });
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
    const sessionReadable = { launchDir: realDir, extraReadable: workerExtraReadable(session.cwd, dataDir, stateDir, homeDir) };
    const readCapabilities = agentCapabilityReader(options, vendor, ctx);
    const { capabilities, capabilityFingerprint, inventory } = (await readCapabilities?.()) ?? {};
    const readonlyPolicy = !readonly
      ? undefined
      : buildReadonlyPolicy({
          homeDir,
          stateDir,
          ...(options.env ? { env: options.env } : {}),
          protectedRoots: [dataDir, sideChatMemory.root, ...extraRoots ?? []],
          workerReadBoundary: {
            readScope: dataDirReadScope({ dataDir, ...sessionReadable }),
            isolatedReadDir: { root: sideChatMemory.root, ...(isolatedMemoryDir === undefined ? {} : { allow: isolatedMemoryDir }) },
          },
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
        vendor, platform, workerStatus: latest.worker.status,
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
      platform,
      ...(role === "pm" ? { autoCompactWindow: PM_AUTO_COMPACT_WINDOW, claudeCodeMode: ctx.claudeCodeMode } : {}),
    };
    const vendorFiles = buildVendorFiles?.({ ...vendorInput, capabilities });
    const settings = vendorFiles?.settings;
    const baseSettings = settings !== undefined && capabilities !== undefined
      ? buildVendorFiles?.(vendorInput)?.settings
      : settings;
    let settingsFile: string | undefined;
    if (settings !== undefined) {
      settingsFile = join(dir, "settings.json");
      writeFileSync(settingsFile, settings, { mode: 0o600 });
    }
    let skillsDir: string | undefined;
    if (role === "pm") skillsDir = writeProductSkills(dir);
    else removeProductSkills(dir);
    const reviewEnv =
      role === "worker" && ctx.worker?.review !== undefined
        ? writePushGuardHook(dir, REVIEW_PRE_PUSH_HOOK)
        : role === "worker" && ctx.worker?.readonly === true
          ? writePushGuardHook(dir, READONLY_PRE_PUSH_HOOK)
          : {};
    const writeScope = nativeReadonly
      ? null
      : workerWriteScope({
          role,
          readonly,
          dataDir,
          ...(extraRoots && extraRoots.length > 0 ? { protectedRoots: extraRoots } : {}),
          deniedRoots: [sideChatMemory.root],
          ...(isolatedMemoryDir === undefined ? {} : { isolatedReadDir: { root: sideChatMemory.root, allow: isolatedMemoryDir } }),
          cwd: session.cwd,
          addDirs: sessionReadable.extraReadable,
          launchDir: sessionReadable.launchDir,
        });
    const promptEnv: SystemPromptEnv = role === "pm"
      ? { cwd: session.cwd, launchDir: dir }
      : {
          cwd: session.cwd,
          runtime: deriveLaunchRuntimeBoundary({
            ctx, session, vendor: vendor ?? promptVendor, platform, osSandboxed, readonlyKernelSandboxed, outerSandbox, writeScope, homeDir,
            projectPolicy: options.capabilityPolicies?.getPmCapabilityPolicy(ctx.pm.id),
            inventory,
          }),
        };
    const memoryListing = sideChatSnapshotReady ? undefined : launchMemoryListing(seat, isolatedMemoryDir, pmMemoryRoot, previousListing);
    if (!sideChatSnapshotReady) writeFileSync(promptFile, buildSystemPrompt(seat, promptVendor, promptEnv, memoryListing?.text), { mode: 0o600 });
    if (outerSandbox === "enforced") await prepareOsSandbox({ dataDir, stateDir, writeScope, readonly: readonlyPolicy });
    const env = options.env ?? process.env;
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
      ...(ctx.reviewWorkspace ? { reviewWorkspace: ctx.reviewWorkspace } : {}),
      memoryListing,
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
        ...(ctx.worker?.review?.independent ? { GIT_NO_REPLACE_OBJECTS: "1" } : {}),
      },
      fingerprint: launchFingerprint({
        prompt: buildFingerprintPrompt(seat, promptVendor, promptEnv),
        settings: baseSettings ?? "",
        readonly: readonlyPolicy,
        ...(skillsDir === undefined ? {} : { skills: productSkillsCatalogEntry() }),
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
