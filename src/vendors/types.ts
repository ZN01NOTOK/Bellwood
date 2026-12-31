import type { CapabilityIsolationMap, CapabilityKey } from "../shared/pm-capabilities.ts";
import type { SandboxPlatform } from "../shared/sandbox-approval.ts";
import type { QuotaWindowKey } from "../shared/vendors.ts";

export interface FetchedQuotaSpec {
  args: readonly string[];
  /** stderr that means the CLI is waiting for a login and will never answer. */
  signedOut: RegExp;
  groups: readonly { key: string; name: string; match: string; modelPattern?: RegExp; errorPattern?: RegExp }[];
  windows: Readonly<Record<string, QuotaWindowKey>>;
}

export interface VendorStatusScopeSpec {
  quota: "vendor" | "groups" | "provider_prefix" | "model";
  auth: "vendor" | "bucket";
  defaultBucket?: string;
  normalizeBucketModel?: (model: string) => string;
}

interface ComposerSpec {
  commandPrefix: string;
  compactCommand: string;
  blockedCommands: Readonly<Record<string, string>>;
}

export type FailureKind = "busy" | "quota" | "network" | "missing" | "start" | "auth" | "account_blocked" | "context";

export type ToolAction =
  | "command"
  | "read"
  | "edit"
  | "write"
  | "search"
  | "web_search"
  | "web_fetch"
  | "skill"
  | "subagent"
  | "todo"
  | "todo_read"
  | "tool_search"
  | "connector"
  | "connector_resource";

export interface RouterModelPreset {
  readonly model: string;
  readonly effort: string;
}

export interface VendorModelsSpec {
  bundled: readonly { id: string; label: string; efforts?: readonly string[] }[];
  customModel: boolean;
  customModelExample: string;
  efforts: readonly string[];
  effortLabels?: Readonly<Record<string, string>>;
  readonly routerDefault: RouterModelPreset;
  // agy errors when model and effort flags disagree, so effort is appended to the model ID instead.
  effortInModelId?: boolean;
  flags?: { model: string; effort: string };
  shortName?: (model: string) => string | null;
}

export interface VendorBuiltInSandboxSpec {
  readonly platforms: readonly SandboxPlatform[];
  readonly computerUseCapabilities: readonly CapabilityKey[];
  readonly computerUsePlugins?: readonly string[];
  readonly ownSandboxOnArgs?: readonly string[];
}

interface VendorCapabilities {
  backgroundWake: boolean;
  readonly: "settings" | "driver" | "os_sandbox";
  readonlyHubUnavailable?: readonly SandboxPlatform[];
  // resident: survives vendor compaction; first_message: prepended to the first user message.
  systemPrompt: "resident" | "first_message";
  skills: "native" | "read_file";
  isolation: CapabilityIsolationMap;
  pluginIsolation?: Partial<CapabilityIsolationMap>;
  explicitDefaultModel?: boolean;
  // macOS sandboxes cannot nest, so the vendor's own sandbox is disabled inside the OS sandbox.
  ownSandboxOffArgs?: readonly string[];
  builtInSandbox?: VendorBuiltInSandboxSpec;
  design?: VendorDesignSpec;
}

/** Publishing a design to a private page. Only Workers started with --design get the env and allow rules. */
export interface VendorDesignSpec {
  readonly name: string;
  readonly env: Readonly<Record<string, string>>;
  readonly allow: readonly string[];
  // Chinese prompt text: which of the vendor's own tools to use, and the usual reasons they are missing.
  readonly how: string;
  readonly missing: string;
}

export type ChecklistSource = "todo_tool" | "plan_update" | "extension";

export interface VendorChecklistSpec {
  // An empty list means the vendor reports no checklist and the chat shows only the action line.
  sources: readonly ChecklistSource[];
  // Switches that turn on a checklist tool the CLI hides by default; the vendor's launch builder applies them.
  // An appendToList value joins a comma-separated variable the user may already set.
  enable?: { args?: readonly string[]; env?: Readonly<Record<string, string | { appendToList: string }>> };
  // The tool name the prompt tells the agent to keep its list in; set exactly when `sources` is non-empty.
  promptTool?: string;
}

export interface VendorOsKeyringAnchor {
  readonly kind: "exact" | "suffix";
  readonly winTarget?: string;
  readonly macosService?: string;
  readonly macosAccount?: string;
  readonly macosServiceHashEnv?: string;
  readonly linuxService?: string;
  readonly linuxUsername?: string;
  readonly mode?: "always" | "when_no_file_creds" | "codex_keyring_mode";
}

export interface VendorCredentialDirAnchor {
  readonly rel: string;
  readonly ext: string;
}

export interface VendorCredentialAnchors {
  readonly files?: readonly string[];
  readonly fileCreds?: readonly string[];
  readonly dirs?: readonly VendorCredentialDirAnchor[];
  readonly envVars?: readonly string[];
  readonly claudeConfigDirEnv?: string;
  readonly claudeAccountFile?: string;
  readonly sqliteAccountDb?: {
    readonly rel: string;
    readonly tables: readonly string[];
  };
  readonly osKeyring?: readonly VendorOsKeyringAnchor[];
}

export interface VendorSpec<Id extends string = string> {
  // Stored in agent_sessions.vendor and pms.vendor; never change after release.
  id: Id;
  label: string;
  cli: {
    command: string;
    envVar: string;
    loginCommand: string;
  };
  home: {
    dirs: readonly string[];
    readonlySecrets: readonly string[];
    catalogWatchPaths: readonly string[];
    catalogProbeStatePaths?: readonly string[];
    configHome?: { rel: string; env: string };
    credentialAnchors?: VendorCredentialAnchors;
  };
  models: VendorModelsSpec;
  quota?: { name: string; windows: readonly QuotaWindowKey[]; warningStatus?: string; fetched?: FetchedQuotaSpec };
  statusScope?: VendorStatusScopeSpec;
  composer: ComposerSpec;
  prompt: {
    subagentTools: readonly string[];
    backgroundCommandTool: string;
    instructionFile?: string;
    vendorOnlyTools?: string;
    skillNamePrefix?: string;
  };
  failure: {
    serviceName: string;
    rawHint?: RegExp;
    rawHintPriority?: number;
  };
  handover?: {
    tokenThreshold?: number;
    transcriptPortable?: boolean;
    maxSingleMessageBytes?: number;
    exclusiveSession?: boolean;
  };
  // Names are merged across vendors, so one name must map to one action everywhere.
  tools?: { activity?: "proposed" | "running"; actions: Readonly<Record<string, ToolAction>> };
  checklist: VendorChecklistSpec;
  skillSignals: SkillSignals;
  capabilities: VendorCapabilities;
}

export interface SkillSignals {
  outputField: string;
  outputLinePrefix?: RegExp;
  readByPath?: Readonly<Record<string, { ok: RegExp; fromStart?: Readonly<Record<string, number>> }>>;
  userTriggers?: readonly string[];
  toolNameKeys?: readonly string[];
}

export function defineVendor<const Id extends string>(
  spec: VendorSpec<Id> & { models: { flags: { model: string; effort: string } } },
): VendorSpec<Id> & { models: { flags: { model: string; effort: string } } };
export function defineVendor<const Id extends string>(spec: VendorSpec<Id>): VendorSpec<Id>;
export function defineVendor<const Id extends string>(spec: VendorSpec<Id>): VendorSpec<Id> {
  return spec;
}

export function commandNameOf(text: string, prefix: string): string | null {
  if (!text.startsWith(prefix)) return null;
  const name = text.slice(prefix.length).split(/\s/u, 1)[0] ?? "";
  return name === "" || name.includes("/") ? null : name;
}

export function blockedCommands(reason: string, names: readonly string[]): Record<string, string> {
  return Object.fromEntries(names.map((name) => [name, reason]));
}

export function capitalize(word: string): string {
  return word.charAt(0).toUpperCase() + word.slice(1);
}
