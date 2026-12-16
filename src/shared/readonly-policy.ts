// Paths must already be realpath'd: macOS /var is /private/var and sandboxes match real paths.

import { CREDENTIAL_HOME_PATHS } from "./secret-paths.ts";
import type { SessionCapabilities, WorkerCapabilityMode } from "./pm-capabilities.ts";
import type { DataDirReadScope } from "./write-scope.ts";
import { VENDOR_LIST } from "../vendors/registry.ts";

export interface ConnectorToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
}

export interface ReadonlyMcpServerCatalog {
  readonly tools: Readonly<Record<string, ConnectorToolAnnotations | null>>;
  readonly probed: boolean;
  readonly truncated?: boolean;
}

export type ReadonlyMcpCatalog = Readonly<Record<string, ReadonlyMcpServerCatalog>>;

export interface ReadonlyConnectorPolicy {
  extraAllow: string[];
  deny: string[];
  mountedServers?: string[];
  allowUnannotatedServers?: string[];
  catalog?: ReadonlyMcpCatalog;
  /** MCP server name to the id of the vendor plugin that provides it. */
  pluginOf?: Readonly<Record<string, string>>;
}

export type ReadonlyMcpDecisionReason =
  | "unresolved_identity"
  | "policy_denied"
  | "destructive_hint"
  | "non_readonly_hint"
  | "extra_allow"
  | "readonly_hint"
  | "custom_server_unannotated"
  | "missing_readonly_hint"
  | "unprobed_server";

export interface ReadonlyMcpDecision {
  readonly allowed: boolean;
  readonly reason: ReadonlyMcpDecisionReason;
}

export interface ReadonlyMcpEvaluationContext {
  readonly wireAnnotations?: ConnectorToolAnnotations | null;
  readonly inspected?: boolean;
}

export interface ReadonlyMcpHookPlan {
  readonly allowTools: readonly string[];
  readonly allowRules: readonly string[];
  readonly denyRules: readonly string[];
  readonly allowUnannotatedServers: readonly string[];
}

export interface ReadonlyConnectorCapabilitiesInput {
  readonly workerMode: WorkerCapabilityMode;
  readonly capabilities?: SessionCapabilities;
  readonly catalog?: ReadonlyMcpCatalog;
  readonly extraAllow?: readonly string[];
  readonly deny?: readonly string[];
}

export interface IsolatedReadDir {
  readonly root: string;
  readonly allow?: string;
}

/** A regular Worker's read boundary, kept for helpers that are not the read-only Worker: unverified stdio MCP probes, and the Windows restricted-token fallback whose Worker SID group still carries the data directory read deny. */
export interface WorkerReadBoundary {
  readonly readScope: DataDirReadScope;
  readonly isolatedReadDir?: IsolatedReadDir;
}

/** A read-only Worker reads what the PM reads; these fields only bound its writes, staged copies, and MCP gates. */
export interface ReadonlyPolicy {
  /** Home credentials stay out of writable caches and staged vendor homes; they are not hidden from reads. */
  secretPaths: string[];
  secretGlobs: string[];
  connectors: ReadonlyConnectorPolicy;
  stateDir?: string;
  protectedRoots?: string[];
  workerReadBoundary?: WorkerReadBoundary;
}

export const READONLY_SECRET_HOME_PATHS: readonly string[] = [
  ...CREDENTIAL_HOME_PATHS,
  ...VENDOR_LIST.flatMap((spec) => spec.home.readonlySecrets),
];

/** Code host CLI logins (and the keychain `gh` keeps its token in) that a trigger command may read to ask about checks. */
export const TRIGGER_READABLE_HOME_PATHS: readonly string[] = [".config/gh", ".config/hub", ".git-credentials", "Library/Keychains"];

export const TRIGGER_SECRET_HOME_PATHS: readonly string[] = READONLY_SECRET_HOME_PATHS.filter((p) => !TRIGGER_READABLE_HOME_PATHS.includes(p));

export const READONLY_SECRET_GLOBS: readonly string[] = ["**/.env", "**/.env.*", "**/*.pem", "**/*.key", "**/id_rsa*", "**/id_ed25519*"];

function escapeRegexChar(s: string): string {
  return s.replace(/[.^$*+?()[\]{}|\\]/g, "\\$&");
}

export function secretGlobRegex(glob: string): string {
  const tail = glob.replace(/^\*\*\//, "");
  return `/${tail.split("*").map(escapeRegexChar).join("[^/]*")}$`;
}

const READONLY_SECRET_GLOB_MATCHERS = READONLY_SECRET_GLOBS.map((g) => new RegExp(secretGlobRegex(g), "i"));

export function isSecretFileName(name: string): boolean {
  return READONLY_SECRET_GLOB_MATCHERS.some((re) => re.test(`/${name}`));
}

const READONLY_CONNECTORS: Readonly<ReadonlyPolicy["connectors"]> = { extraAllow: [], deny: [] };

export interface ReadonlyPolicyInput {
  homeDir: string;
  /** Defaults to READONLY_SECRET_HOME_PATHS. */
  homeSecrets?: readonly string[];
  stateDir: string;
  protectedRoots?: readonly string[];
  connectors?: Partial<ReadonlyPolicy["connectors"]>;
  workerReadBoundary?: WorkerReadBoundary;
  env?: Readonly<Record<string, string | undefined>>;
}

function isWindowsStylePath(p: string): boolean {
  return /^[A-Za-z]:/.test(p) || (p.includes("\\") && !p.includes("/"));
}

function joinPath(base: string, rel: string): string {
  const sep = base.includes("\\") && !base.includes("/") ? "\\" : "/";
  return `${base.replace(/[\\/]+$/, "")}${sep}${rel.replace(/[\\/]/g, sep)}`;
}

function readOverrideEnv(
  env: Readonly<Record<string, string | undefined>>,
  key: string,
  caseInsensitive: boolean,
): string | undefined {
  const direct = env[key];
  if (typeof direct === "string" && direct.trim() !== "") return direct.trim();
  if (!caseInsensitive) return undefined;
  const lower = key.toLowerCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === lower && typeof v === "string" && v.trim() !== "") return v.trim();
  }
  return undefined;
}

function expandTildeBase(raw: string, homeDir: string): string {
  if (raw === "~") return homeDir;
  if (raw.startsWith("~/") || raw.startsWith("~\\")) {
    return joinPath(homeDir, raw.slice(2));
  }
  return raw;
}

// A vendor home override (CODEX_HOME, KIMI_CODE_HOME, ...) moves that vendor's secrets out of the default home.
function overriddenHomeSecretPaths(
  homeDir: string,
  env: Readonly<Record<string, string | undefined>>,
  homeSecrets: readonly string[],
): string[] {
  const caseInsensitive = process.platform === "win32" || isWindowsStylePath(homeDir);
  return VENDOR_LIST.flatMap(({ home }) => {
    if (!home.configHome) return [];
    const rawBase = readOverrideEnv(env, home.configHome.env, caseInsensitive);
    if (!rawBase) return [];
    const base = expandTildeBase(rawBase, homeDir);
    const prefix = `${home.configHome.rel}/`;
    return home.readonlySecrets
      .filter((rel) => rel.startsWith(prefix) && homeSecrets.includes(rel))
      .map((rel) => joinPath(base, rel.slice(prefix.length)));
  });
}

export function buildReadonlyPolicy(input: ReadonlyPolicyInput): ReadonlyPolicy {
  const homeSecrets = input.homeSecrets ?? READONLY_SECRET_HOME_PATHS;
  return {
    secretPaths: [
      ...new Set([
        ...homeSecrets.map((p) => joinPath(input.homeDir, p)),
        ...overriddenHomeSecretPaths(input.homeDir, input.env ?? process.env, homeSecrets),
      ]),
    ],
    secretGlobs: [...READONLY_SECRET_GLOBS],
    stateDir: input.stateDir,
    connectors: {
      ...input.connectors,
      extraAllow: [...(input.connectors?.extraAllow ?? READONLY_CONNECTORS.extraAllow)],
      deny: [...(input.connectors?.deny ?? READONLY_CONNECTORS.deny)],
    },
    ...(input.protectedRoots && input.protectedRoots.length > 0
      ? { protectedRoots: [...input.protectedRoots] }
      : {}),
    ...(input.workerReadBoundary === undefined ? {} : { workerReadBoundary: input.workerReadBoundary }),
  };
}

export function connectorRuleMatches(rule: string, server: string, tool: string): boolean {
  const slash = rule.indexOf("/");
  const ruleServer = slash < 0 ? rule : rule.slice(0, slash);
  const ruleTool = slash < 0 ? "*" : rule.slice(slash + 1);
  return (ruleServer === "*" || ruleServer === server) && (ruleTool === "*" || ruleTool === tool);
}

export function connectorToolAllowed(
  policy: Pick<ReadonlyPolicy, "connectors">,
  server: string,
  tool: string,
  annotations: ConnectorToolAnnotations | null | undefined,
): boolean {
  return evaluateReadonlyMcpTool(policy, server, tool, { wireAnnotations: annotations }).allowed;
}

export function mergeConnectorAnnotations(
  wire: ConnectorToolAnnotations | null | undefined,
  catalog: ConnectorToolAnnotations | null | undefined,
): ConnectorToolAnnotations | null {
  if (!wire && !catalog) return null;
  const read = [wire?.readOnlyHint, catalog?.readOnlyHint];
  const destructive = [wire?.destructiveHint, catalog?.destructiveHint];
  return {
    ...(read.includes(false) ? { readOnlyHint: false } : read.includes(true) ? { readOnlyHint: true } : {}),
    ...(destructive.includes(true) ? { destructiveHint: true } : destructive.includes(false) ? { destructiveHint: false } : {}),
  };
}

export function evaluateReadonlyMcpTool(
  { connectors }: Pick<ReadonlyPolicy, "connectors">,
  server: string,
  tool: string,
  context: ReadonlyMcpEvaluationContext = {},
): ReadonlyMcpDecision {
  if ([server, tool].some((part) => !part.trim() || part.trim() !== part || part === "?" || /[/*]/u.test(part))) {
    return { allowed: false, reason: "unresolved_identity" };
  }
  const matches = (rule: string) => connectorRuleMatches(rule, server, tool);
  if (connectors.deny.some(matches) || (connectors.mountedServers && !connectors.mountedServers.includes(server))) {
    return { allowed: false, reason: "policy_denied" };
  }
  const entry = connectors.catalog && Object.hasOwn(connectors.catalog, server) ? connectors.catalog[server] : undefined;
  const listed = entry?.probed && Object.hasOwn(entry.tools, tool);
  const hints = mergeConnectorAnnotations(context.wireAnnotations, listed ? entry.tools[tool] : null);
  if (hints?.destructiveHint === true) return { allowed: false, reason: "destructive_hint" };
  if (hints?.readOnlyHint === false) return { allowed: false, reason: "non_readonly_hint" };
  if ((entry && !listed) || context.inspected === false) return { allowed: false, reason: "unprobed_server" };
  if (connectors.extraAllow.some(matches)) return { allowed: true, reason: "extra_allow" };
  const custom = connectors.allowUnannotatedServers?.includes(server);
  if (custom && !listed && !context.inspected) return { allowed: false, reason: "unprobed_server" };
  if (hints?.readOnlyHint === true) return { allowed: true, reason: "readonly_hint" };
  if (custom) return { allowed: true, reason: "custom_server_unannotated" };
  return { allowed: false, reason: "missing_readonly_hint" };
}

function sorted(values: readonly string[]): string[] {
  return [...new Set(values)].sort();
}

export function buildReadonlyConnectorPolicy(input: ReadonlyConnectorCapabilitiesInput): ReadonlyConnectorPolicy {
  const allowed = sorted(input.capabilities?.allow.mcp ?? []);
  return {
    extraAllow: sorted(input.extraAllow ?? []),
    deny: sorted([...(input.deny ?? []), ...(input.capabilities?.deny.mcp ?? []).map((server) => server + "/*")]),
    ...(input.workerMode === "inherit" ? {} : { mountedServers: input.workerMode === "custom" ? allowed : [] }),
    allowUnannotatedServers: input.workerMode === "custom" ? allowed : [],
    ...(input.catalog && { catalog: input.catalog }),
  };
}

export function compileReadonlyMcpHookPlan(policy: Pick<ReadonlyPolicy, "connectors">): ReadonlyMcpHookPlan {
  const { connectors } = policy;
  const allowTools: string[] = [];
  const denyRules = [...connectors.deny];
  for (const [server, entry] of Object.entries(connectors.catalog ?? {})) {
    if (!entry.probed) denyRules.push(server + "/*");
    for (const tool of Object.keys(entry.tools)) {
      const rules = evaluateReadonlyMcpTool(policy, server, tool).allowed ? allowTools : denyRules;
      rules.push(server + "/" + tool);
    }
  }
  return {
    allowTools: sorted(allowTools),
    allowRules: sorted(connectors.extraAllow),
    denyRules: sorted(denyRules),
    allowUnannotatedServers: sorted(connectors.allowUnannotatedServers ?? []),
  };
}
