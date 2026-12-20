import { LRUCache } from "lru-cache";
import {
  COMMANDS_FRESH_MS,
  COMMANDS_RETRY_MS,
  INHERIT_WORKER_CAPABILITIES,
  isAgentVendor,
  isInternalSkillCommand,
  MAX_COMMAND_CACHE_ENTRIES,
  MAX_CONCURRENT_COMMAND_QUERIES,
  PROBE_SHUTDOWN_DRAIN_MS,
  resolveSessionCapabilities,
  workerCapabilityPolicy,
  type AgentSessionRow,
  type AgentVendor,
  type CapabilityInventory,
  type CapabilityPolicy,
  type ComposerCommand,
  type PmId,
  type SessionCapabilities,
  type SessionId,
  type WorkerCapabilities,
} from "../shared/index.ts";
import { LOG_PREFIX } from "../shared/names.ts";
import type { VendorComposer } from "./vendors/index.ts";

export interface CommandsRequest {
  sessionId: SessionId;
  vendor: string;
  cwd: string;
  addDirs: readonly string[];
}

export interface CommandCatalogsOptions {
  protectedSession?: (sessionId: SessionId) => boolean;
  vendors: Readonly<Partial<Record<AgentVendor, VendorComposer>>>;
  queryRunning: (sessionId: SessionId) => Promise<ComposerCommand[] | null>;
  resolveCapabilities?: (
    request: CommandsRequest,
    signal: AbortSignal,
  ) => Promise<SessionCapabilities | null> | SessionCapabilities | null;
  now?: () => number;
  log?: (line: string) => void;
  maxConcurrent?: number;
  maxEntries?: number;
}

export interface CommandCatalogs {
  list(request: CommandsRequest): Promise<ComposerCommand[]>;
  cached(request: Omit<CommandsRequest, "sessionId">): ComposerCommand[] | null;
  update(request: Omit<CommandsRequest, "sessionId">, commands: ComposerCommand[]): void;
  close(): Promise<void>;
}

interface Entry {
  commands: ComposerCommand[] | null;
  at: number;
  failedAt: number | null;
  inflight: Promise<void> | null;
}

export function filterCommandsByCapabilities(
  commands: readonly ComposerCommand[],
  capabilities: SessionCapabilities | null,
): ComposerCommand[] {
  if (capabilities === null) return [...commands];
  const deniedSkills = new Set(capabilities.deny.skills);
  const allowedSkills = new Set(capabilities.allow.skills.map((s) => s.name));
  const deniedMcp = new Set([...capabilities.deny.mcp, ...capabilities.deny.connectors]);
  const sanitizedDeniedMcp = new Set([...deniedMcp].map((name) => name.replace(/[^A-Za-z0-9_]/g, "_")));
  const deniedPlugins = new Set(capabilities.deny.plugins);
  const deniedPluginPrefixes = new Set<string>();
  for (const id of deniedPlugins) {
    const prefix = id.split("@")[0]?.trim();
    if (prefix) deniedPluginPrefixes.add(prefix);
  }
  for (const [skillName, pluginId] of Object.entries(capabilities.deny.pluginOf.skills)) {
    if (!deniedPlugins.has(pluginId)) continue;
    const sep = skillName.indexOf(":");
    if (sep > 0) deniedPluginPrefixes.add(skillName.slice(0, sep));
  }

  return commands.filter((cmd) => {
    if (cmd.builtin === true) return true;
    const name = cmd.name;
    const bare = name.startsWith("skill:") ? name.slice("skill:".length) : name;
    if (allowedSkills.has(name) || allowedSkills.has(bare)) return true;
    if (deniedSkills.has(name) || deniedSkills.has(bare)) return false;
    if (name.startsWith("mcp__")) {
      const rest = name.slice("mcp__".length);
      const sep = rest.indexOf("__");
      const server = sep > 0 ? rest.slice(0, sep) : rest;
      if (deniedMcp.has(server) || sanitizedDeniedMcp.has(server)) return false;
    }
    const colon = name.indexOf(":");
    if (colon > 0 && deniedPluginPrefixes.has(name.slice(0, colon))) return false;
    return true;
  });
}

export interface SessionCapabilitiesResolverDeps {
  sessions: { get(sessionId: SessionId): Pick<AgentSessionRow, "role" | "pmId"> | null };
  ledger: {
    getRouterCapabilityPolicy(): CapabilityPolicy;
    getPmCapabilityPolicy(pmId: PmId): CapabilityPolicy;
    pmProjectMainFolder(pmId: PmId): string | null;
    getLaunchContext(sessionId: SessionId): { workerCapabilities?: WorkerCapabilities };
  };
  capabilityInventory: { get(scope: { projectDir: string | null }): Promise<CapabilityInventory> };
  signal?: AbortSignal;
}

export function createSessionCapabilitiesResolver(
  deps: SessionCapabilitiesResolverDeps,
): (request: CommandsRequest, signal?: AbortSignal) => Promise<SessionCapabilities | null> {
  return async (request, signal) => {
    const isStopped = () => deps.signal?.aborted === true || signal?.aborted === true;
    if (isStopped() || !isAgentVendor(request.vendor)) return null;
    const session = deps.sessions.get(request.sessionId);
    if (session === null) return null;
    if (session.role === "assistant") {
      const snapshot = await deps.capabilityInventory.get({ projectDir: null });
      if (isStopped()) return null;
      return resolveSessionCapabilities(deps.ledger.getRouterCapabilityPolicy(), snapshot, request.vendor);
    }
    if (session.pmId === null) return null;
    const projectDir = deps.ledger.pmProjectMainFolder(session.pmId);
    const snapshot = await deps.capabilityInventory.get({ projectDir });
    if (isStopped()) return null;
    const projectPolicy = deps.ledger.getPmCapabilityPolicy(session.pmId);
    let policy = projectPolicy;
    if (session.role === "worker") {
      try {
        const launchCtx = deps.ledger.getLaunchContext(request.sessionId);
        policy = workerCapabilityPolicy(
          projectPolicy,
          launchCtx.workerCapabilities ?? INHERIT_WORKER_CAPABILITIES,
          snapshot,
          request.vendor,
        );
      } catch {
        policy = projectPolicy;
      }
    }
    return resolveSessionCapabilities(policy, snapshot, request.vendor);
  };
}

function keyOf(request: Omit<CommandsRequest, "sessionId">): string {
  return JSON.stringify([request.vendor, request.cwd, ...request.addDirs]);
}

export function createCommandCatalogs(options: CommandCatalogsOptions): CommandCatalogs {
  const now = options.now ?? Date.now;
  const log = options.log ?? (() => {});
  const maxConcurrent = options.maxConcurrent ?? MAX_CONCURRENT_COMMAND_QUERIES;
  const maxEntries = options.maxEntries ?? MAX_COMMAND_CACHE_ENTRIES;
  const entries = new LRUCache<string, Entry>({ max: Math.max(1, maxEntries) });
  const inflight = new Set<Promise<void>>();
  const controller = new AbortController();
  let closed = false;
  let active = 0;
  const waiting: Array<{ go: () => void; cancel: () => void }> = [];

  /** Queue when all spawn slots are busy; shutdown cancels queued requests. */
  const acquire = (): Promise<void> => {
    if (closed) return Promise.reject(new Error("cancelled"));
    if (active < maxConcurrent) {
      active++;
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => waiting.push({ go: resolve, cancel: () => reject(new Error("cancelled")) }));
  };
  const release = () => {
    const next = waiting.shift();
    if (next) next.go();
    else active--;
  };

  const vendorOf = (vendor: string): VendorComposer | null =>
    Object.hasOwn(options.vendors, vendor) ? (options.vendors[vendor as AgentVendor] ?? null) : null;

  const entryOf = (key: string): Entry => {
    let entry = entries.get(key);
    if (!entry) {
      entry = { commands: null, at: 0, failedAt: null, inflight: null };
      entries.set(key, entry);
    }
    return entry;
  };

  const store = (key: string, entry: Entry, commands: ComposerCommand[]) => {
    entries.set(key, entry);
    entry.commands = commands;
    entry.at = now();
    entry.failedAt = null;
  };

  const ask = (vendor: VendorComposer, request: CommandsRequest, key: string, entry: Entry): Promise<void> => {
    if (entry.inflight) return entry.inflight;
    const running = (async () => {
      try {
        await acquire();
        try {
          store(key, entry, await vendor.queryCommands({ cwd: request.cwd, addDirs: request.addDirs }, controller.signal));
        } finally {
          release();
        }
      } catch (error) {
        entry.failedAt = now();
        if (!closed) log(`${LOG_PREFIX} 没问到 ${request.vendor} 在 ${request.cwd} 的命令列表（${error instanceof Error ? error.message : String(error)}），先给空列表`);
      }
    })().finally(() => {
      entry.inflight = null;
      inflight.delete(running);
    });
    entry.inflight = running;
    inflight.add(running);
    return running;
  };

  const visible = async (vendor: VendorComposer, request: CommandsRequest, commands: ComposerCommand[] | null) => {
    const base = (commands ?? []).filter((c) => !vendor.isHiddenCommand(c) && !isInternalSkillCommand(c.name));
    if (closed || base.length === 0 || options.resolveCapabilities === undefined) return base;
    let caps: SessionCapabilities | null = null;
    try {
      caps = await options.resolveCapabilities(request, controller.signal);
    } catch {
      caps = null;
    }
    if (closed) return base;
    return filterCommandsByCapabilities(base, caps);
  };

  return {
    async list(request) {
      const vendor = vendorOf(request.vendor);
      if (vendor === null) return [];
      const key = keyOf(request);
      const entry = entryOf(key);
      if (closed) return visible(vendor, request, entry.commands);
      const running = await options.queryRunning(request.sessionId).catch(() => null);
      if (running !== null) {
        store(key, entry, running);
        return visible(vendor, request, running);
      }
      if (closed || options.protectedSession?.(request.sessionId)) return visible(vendor, request, entry.commands);
      const retryOk = entry.failedAt === null || now() - entry.failedAt >= COMMANDS_RETRY_MS;
      if (entry.commands === null) {
        if (entry.inflight || retryOk) await ask(vendor, request, key, entry);
      } else if (!entry.inflight && now() - entry.at >= COMMANDS_FRESH_MS && retryOk) {
        void ask(vendor, request, key, entry);
      }
      return visible(vendor, request, entry.commands);
    },
    cached: (request) => entries.peek(keyOf(request))?.commands ?? null,
    update(request, commands) {
      if (closed || vendorOf(request.vendor) === null) return;
      const key = keyOf(request);
      store(key, entryOf(key), commands);
    },
    async close() {
      closed = true;
      controller.abort();
      for (const w of waiting.splice(0)) w.cancel();
      if (inflight.size === 0) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.allSettled([...inflight]),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, PROBE_SHUTDOWN_DRAIN_MS);
          timer.unref();
        }),
      ]);
      clearTimeout(timer);
    },
  };
}
