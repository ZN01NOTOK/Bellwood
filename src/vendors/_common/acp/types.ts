import type { ToolFact } from "../../../shared/tool-activity.ts";
import type {
  AuthMethod,
  ClientCapabilities,
  ClientContext,
  ContentBlock,
  CreateElicitationRequest,
  CreateElicitationResponse,
  Implementation,
  InitializeResponse,
  JsonRpcId,
  McpServer,
  PermissionOptionKind,
  PromptResponse,
  RequestPermissionOutcome,
  RequestPermissionRequest,
  SessionConfigOption,
  SessionModeState,
  ToolCall,
  ToolCallUpdate,
  ToolKind,
} from "@agentclientprotocol/sdk/unstable";
import type { AcpChecklistConfig } from "./checklist.ts";
import type {
  AgentSessionRow,
  AgentVendor,
  ConnectorToolAnnotations,
  DriverOptions,
  LaunchFiles,
  ReadonlyPolicy,
} from "../../../shared/index.ts";
import type {
  ReadonlyEnforcementMode,
  ReadonlySandboxInput,
  ScopedSpawn,
  SpawnCommand,
} from "../../../daemon/driver/write-scope.ts";
import type { VendorComposerBase } from "../../../daemon/vendors/types.ts";

export interface AcpLaunchContext {
  row: AgentSessionRow;
  files: LaunchFiles;
  resume: boolean;
  executablePath: string;
  readonlyMode?: ReadonlyEnforcementMode;
}

export interface AcpSessionSetupContext {
  row: AgentSessionRow;
  files: LaunchFiles;
  resumed: boolean;
  sessionId: string;
  init: InitializeResponse;
  modes: SessionModeState | null;
  configOptions: readonly SessionConfigOption[];
  readonlyMode?: ReadonlyEnforcementMode;
}

export interface AcpAuthConfig {
  enabled?: boolean | ((init: InitializeResponse, context: AcpLaunchContext) => boolean);
  preferredMethodId?: string;
  selectMethodId?: (methods: readonly AuthMethod[], init: InitializeResponse, context: AcpLaunchContext) => string | null;
}

export interface AcpContinuationConfig {
  // auto prefers sessionCapabilities.resume, then loadSession, and falls back to load.
  mode?: "load" | "resume" | "auto";
  // Swallow history replayed by session/load so the ledger does not store it twice.
  swallowReplayOnLoad?: boolean;
  fallbackToNewOnFailure?: boolean;
  rebakesPersonaOnResume?: boolean;
}

export interface AcpSessionSetupConfig {
  systemPromptInjection?: "first_turn_new_session" | "every_process_first_turn" | "never";
  preferNativeSystemPrompt?: boolean;
  formatSystemPrompt?: (promptText: string) => string;
  defaultModeId?: string | ((context: AcpSessionSetupContext) => string | null);
  mcpServers?: readonly McpServer[] | ((context: AcpLaunchContext) => readonly McpServer[]);
  extraAdditionalDirectories?: (context: AcpLaunchContext) => readonly string[];
  sessionMeta?: (context: AcpLaunchContext) => Record<string, unknown> | undefined;
}

export interface AcpModelAndEffortInput {
  model: string | null;
  effort: string | null;
  options: readonly SessionConfigOption[];
}

export interface AcpNormalizedModelAndEffort {
  model: string | null;
  effort: string | null;
}

export type AcpModelConfigResolution =
  | { kind: "none" }
  | { kind: "already_active"; value: string }
  | { kind: "update"; configId: string; value: string }
  | {
      kind: "fallback";
      requested: string;
      fallbackValue: string | null;
      update: { configId: string; value: string } | null;
    };

export interface AcpConfigOptionsConfig {
  modelOptionIds?: readonly string[];
  modelCategory?: string;
  effortOptionIds?: readonly string[];
  effortCategory?: string;
  normalizeModelAndEffort?: (params: AcpModelAndEffortInput) => AcpNormalizedModelAndEffort;
  resolveModelValue?: (
    requestedModel: string,
    option: SessionConfigOption | null,
    allOptions: readonly SessionConfigOption[],
    requestedEffort?: string | null,
  ) => string | null;
  fallbackModelValue?: (
    option: SessionConfigOption | null,
    allOptions: readonly SessionConfigOption[],
  ) => string | null;
  resolveEffortValue?: (
    requestedEffort: string,
    option: SessionConfigOption | null,
    allOptions: readonly SessionConfigOption[],
  ) => string | null;
  allowModelUpdateWhenUnlisted?: boolean;
  unlistedModelCandidates?: (params: {
    requestedModel: string | null;
    normalizedModel: string | null;
    effort: string | null;
  }) => readonly string[];
  defaultModel?: () => Promise<string | null>;
  emptyModelRetry?: {
    maxRetries: number;
    delayMs: number;
  };
}

export interface AcpPermissionDecisionContext {
  vendor: AgentVendor;
  request: RequestPermissionRequest;
  readonlyPolicy: ReadonlyPolicy | null;
  closing: boolean;
  signal: AbortSignal;
}

export interface AcpPermissionsConfig {
  allowOptionKinds?: readonly PermissionOptionKind[];
  rejectOptionKinds?: readonly PermissionOptionKind[];
  writeToolKinds?: readonly ToolKind[];
  writeToolNames?: readonly string[];
  resolveToolKind?: (request: RequestPermissionRequest) => ToolKind | null | undefined;
  extractMcpTool?: (request: RequestPermissionRequest) => {
    server: string;
    tool: string;
    annotations?: ConnectorToolAnnotations | null;
  } | null;
  decide?: (
    context: AcpPermissionDecisionContext,
  ) => RequestPermissionOutcome | null | Promise<RequestPermissionOutcome | null>;
}

export interface AcpExtensionRequestContext {
  method: string;
  params: unknown;
  requestId: JsonRpcId;
  signal: AbortSignal;
  agent: ClientContext;
  sessionId: string | null;
  readonlyPolicy: ReadonlyPolicy | null;
}

export interface AcpExtensionNotificationContext {
  method: string;
  params: unknown;
  sessionId: string | null;
}

export interface AcpCustomSessionUpdateContext {
  sessionId: string | null;
  sessionUpdate: string;
  update: Record<string, unknown>;
}

export interface AcpExtensionsConfig {
  // Returning undefined replies -32601 so the child never blocks on an unanswered request.
  onBlockingRequest?: (context: AcpExtensionRequestContext) => unknown | Promise<unknown>;
  // Unattended sessions decline elicitation/create by default.
  onElicitation?: (
    params: CreateElicitationRequest,
    signal: AbortSignal,
  ) => CreateElicitationResponse | Promise<CreateElicitationResponse>;
  onNotification?: (context: AcpExtensionNotificationContext) => void;
  onCustomSessionUpdate?: (context: AcpCustomSessionUpdateContext) => void;
}

export interface AcpReadonlySandboxConfig {
  writableDirs?: (homeDir: string, cwd: string, launch: AcpLaunchContext) => readonly string[];
  writableFileGlobs?: (homeDir: string, cwd: string, launch: AcpLaunchContext) => readonly string[];
  // Vendor config the read-only process must not load, such as MCP server lists.
  hiddenPaths?: (homeDir: string, cwd: string, launch: AcpLaunchContext) => readonly string[];
}

export interface AcpTimeoutsConfig {
  startTimeoutMs?: number;
  interruptGraceMs?: number;
  idleCloseMs?: number;
  shutdownGraceMs?: number;
  commandsTimeoutMs?: number;
  closeSessionGraceMs?: number;
}

export interface AcpErrorConfig {
  classifyTurnError?: (error: unknown) => { subtype: string; message: string };
  classifyStandaloneReply?: (text: string) => { subtype: string; message: string } | null;
  isSessionNotFoundError?: (error: unknown) => boolean;
}

export type AcpPromptOutcomeCheck = (response: PromptResponse) => Promise<{ subtype: string; message: string } | null>;

export interface AcpStaleProcessConfig {
  matchesCommand?: (psArgs: string, row: AgentSessionRow, executablePath: string) => boolean;
}

export interface AcpTrackedToolCall {
  fact?: ToolFact;
  awaitingArgs?: boolean;
  toolCallId: string;
  name: string;
  input: unknown;
  title?: string | null;
  kind?: ToolKind | null;
  usageAtStart: number | null;
  resultEmitted: boolean;
  backgrounded?: boolean;
  backgroundLabel?: string;
  failedDuringSteerCancel?: boolean;
  pending?: boolean;
  lastChecklistJson?: string;
}

export interface AcpDriverConfig {
  vendor: AgentVendor;
  launchArgs: readonly string[] | ((context: AcpLaunchContext) => readonly string[]);
  launchEnv?: (context: AcpLaunchContext) => Record<string, string>;
  clientInfo?: Implementation;
  clientCapabilities?: ClientCapabilities;
  authenticate?: AcpAuthConfig;
  continuation?: AcpContinuationConfig;
  session?: AcpSessionSetupConfig;
  configOptions?: AcpConfigOptionsConfig;
  permissions?: AcpPermissionsConfig;
  extensions?: AcpExtensionsConfig;
  readonlySandbox?: AcpReadonlySandboxConfig;
  timeouts?: AcpTimeoutsConfig;
  errors?: AcpErrorConfig;
  staleProcess?: AcpStaleProcessConfig;
  // Called before each prompt for agents that answer a failed turn with end_turn; the check reports the real failure.
  watchPromptOutcome?: (context: { sessionId: string }) => AcpPromptOutcomeCheck | null;
  // turn: per-turn deltas (default); cumulative: running totals for the current process.
  usageMode?: "turn" | "cumulative";
  extractToolUse?: (
    toolCall: ToolCall | ToolCallUpdate,
    previous?: AcpTrackedToolCall,
  ) => { name: string; input: unknown };
  isBackgroundCommandTool?: (toolName: string) => boolean;
  checklist?: AcpChecklistConfig;
}

export interface AcpDriverOptions extends DriverOptions {
  composer?: VendorComposerBase;
  // @internal Test hook for injecting the read-only sandbox wrapper.
  readonlySpawn?: (base: SpawnCommand, input: ReadonlySandboxInput) => ScopedSpawn;
  platform?: NodeJS.Platform;
}
