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
  allowUnannotatedServers?: string[];
  catalog?: ReadonlyMcpCatalog;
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

export interface ReadonlyPolicy {
  secretPaths: string[];
  secretGlobs: string[];
  connectors: ReadonlyConnectorPolicy;
  stateDir?: string;
  protectedRoots?: string[];
  dataDirScope?: DataDirReadScope;
  dataDirDenied?: string[];
}

export const READONLY_SECRET_HOME_PATHS: readonly string[] = [
  ...CREDENTIAL_HOME_PATHS,
  ...VENDOR_LIST.flatMap((spec) => spec.home.readonlySecrets),
];

/** Code host CLI logins (and the keychain `gh` keeps its token in) that a watch command may read to ask about checks. */
export const WATCH_READABLE_HOME_PATHS: readonly string[] = [".config/gh", ".config/hub", ".git-credentials", "Library/Keychains"];

export const WATCH_SECRET_HOME_PATHS: readonly string[] = READONLY_SECRET_HOME_PATHS.filter((p) => !WATCH_READABLE_HOME_PATHS.includes(p));

export const READONLY_SECRET_GLOBS: readonly string[] = ["**/.env", "**/.env.*", "**/*.pem", "**/*.key", "**/id_rsa*", "**/id_ed25519*"];

const READONLY_CONNECTORS: Readonly<ReadonlyPolicy["connectors"]> = { extraAllow: [], deny: [] };

export interface ReadonlyPolicyInput {
  homeDir: string;
  /** Defaults to READONLY_SECRET_HOME_PATHS. */
  homeSecrets?: readonly string[];
  stateDir: string;
  protectedRoots?: readonly string[];
  connectors?: Partial<ReadonlyPolicy["connectors"]>;
  dataDirScope?: DataDirReadScope;
  dataDirDenied?: readonly string[];
  env?: Readonly<Record<string, string | undefined>>;
}

function joinPath(base: string, rel: string): string {
  const sep = base.includes("\\") && !base.includes("/") ? "\\" : "/";
  return `${base.replace(/[\\/]+$/, "")}${sep}${rel.replace(/\//g, sep)}`;
}

// A vendor home override (CODEX_HOME, KIMI_CODE_HOME, ...) moves that vendor's secrets out of the default home.
function overriddenHomeSecretPaths(env: Readonly<Record<string, string | undefined>>, homeSecrets: readonly string[]): string[] {
  return VENDOR_LIST.flatMap(({ home }) => {
    const base = home.configHome && env[home.configHome.env]?.trim();
    if (!home.configHome || !base) return [];
    const prefix = `${home.configHome.rel}/`;
    return home.readonlySecrets.filter((rel) => rel.startsWith(prefix) && homeSecrets.includes(rel)).map((rel) => joinPath(base, rel.slice(prefix.length)));
  });
}

export function buildReadonlyPolicy(input: ReadonlyPolicyInput): ReadonlyPolicy {
  const homeSecrets = input.homeSecrets ?? READONLY_SECRET_HOME_PATHS;
  return {
    secretPaths: [
      ...new Set([
        ...homeSecrets.map((p) => joinPath(input.homeDir, p)),
        ...overriddenHomeSecretPaths(input.env ?? process.env, homeSecrets),
      ]),
    ],
    secretGlobs: [...READONLY_SECRET_GLOBS],
    stateDir: input.stateDir,
    connectors: {
      extraAllow: [...(input.connectors?.extraAllow ?? READONLY_CONNECTORS.extraAllow)],
      deny: [...(input.connectors?.deny ?? READONLY_CONNECTORS.deny)],
    },
    ...(input.protectedRoots && input.protectedRoots.length > 0
      ? { protectedRoots: [...input.protectedRoots] }
      : {}),
    ...(input.dataDirScope === undefined
      ? {}
      : { dataDirScope: { ...input.dataDirScope, readable: [...input.dataDirScope.readable], connectable: [...input.dataDirScope.connectable] } }),
    ...(input.dataDirDenied === undefined ? {} : { dataDirDenied: [...input.dataDirDenied] }),
  };
}

function connectorRuleMatches(rule: string, server: string, tool: string): boolean {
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
  const { extraAllow, deny } = policy.connectors;
  if (deny.some((rule) => connectorRuleMatches(rule, server, tool))) return false;
  if (extraAllow.some((rule) => connectorRuleMatches(rule, server, tool))) return true;
  return annotations?.readOnlyHint === true && annotations.destructiveHint !== true;
}

/**
 * Precondition: wire and catalog are optional MCP tool annotations from vendor wire metadata and probed tools/list.
 * Postcondition: returns null when both inputs are absent; otherwise merges conservatively so destructiveHint true or readOnlyHint false from either source always wins over readOnlyHint true.
 */
export function mergeConnectorAnnotations(
  _wire: ConnectorToolAnnotations | null | undefined,
  _catalog: ConnectorToolAnnotations | null | undefined,
): ConnectorToolAnnotations | null {
  throw new Error("Not implemented");
}

/**
 * Precondition: policy holds connector allow/deny rules and optional probed catalog; server and tool identify the MCP call.
 * Postcondition: denies unresolved identities, deny matches, destructiveHint true, and readOnlyHint false; allows extraAllow (when not denied or destructive), verified readOnlyHint true, and unannotated tools on allowUnannotatedServers only when inspected/probed; fails closed otherwise.
 */
export function evaluateReadonlyMcpTool(
  _policy: Pick<ReadonlyPolicy, "connectors">,
  _server: string,
  _tool: string,
  _context?: ReadonlyMcpEvaluationContext,
): ReadonlyMcpDecision {
  throw new Error("Not implemented");
}

/**
 * Precondition: input contains the resolved Worker capability mode, optional SessionCapabilities, and optional probed MCP catalog.
 * Postcondition: populates deny with sorted `<server>/*` entries from capabilities.deny.mcp plus explicit deny rules, sets allowUnannotatedServers only when workerMode is "custom" from capabilities.allow.mcp (never for "inherit" or "none"), and attaches sorted extraAllow and catalog copies.
 */
export function buildReadonlyConnectorPolicy(_input: ReadonlyConnectorCapabilitiesInput): ReadonlyConnectorPolicy {
  throw new Error("Not implemented");
}

/**
 * Precondition: policy holds connector rules and optional probed ReadonlyMcpCatalog.
 * Postcondition: returns deterministic sorted allowTools, allowRules, denyRules, and allowUnannotatedServers compiled via evaluateReadonlyMcpTool so pre-tool hooks and runtime permission gates enforce the exact same decisions.
 */
export function compileReadonlyMcpHookPlan(_policy: Pick<ReadonlyPolicy, "connectors">): ReadonlyMcpHookPlan {
  throw new Error("Not implemented");
}
