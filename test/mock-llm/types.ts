// Invariant: domain types stay decoupled from raw HTTP/SSE wire frames.
import type { AgentVendor, RouterCommandRecord } from "../../src/shared/index.ts";
import type { Client, RunningDaemon } from "../e2e/harness.ts";

export type MockLlmDialect =
  | "anthropic-messages"
  | "openai-responses"
  | "openai-chat-completions"
  | "gemini-generate-content";

export interface MockLlmToolCall {
  id?: string;
  name: string;
  arguments: Record<string, unknown>;
  /** Raw input string for OpenAI Responses custom_tool_call items (such as Codex apply_patch). */
  customInput?: string;
}

export interface MockLlmUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
}

export interface MockLlmTurn {
  text?: string;
  textDeltas?: readonly string[];
  thinking?: string;
  toolCalls?: readonly MockLlmToolCall[];
  usage?: MockLlmUsage;
  httpError?: {
    status: number;
    body?: unknown;
    retryAfterSec?: number;
  };
  streamAbortAfterChunk?: number;
  waitForGate?: string;
}

export type MockLlmTurnSource = MockLlmTurn | ((req: RecordedLlmRequest) => MockLlmTurn);

export interface MockLlmMatcher {
  whenLastUserContains?: string;
  whenSystemContains?: string;
  whenToolCallIdReturned?: string;
  whenToolResultContains?: string;
  once?: boolean;
  turn: MockLlmTurnSource;
}

export interface MockLlmScript {
  turns?: readonly MockLlmTurnSource[];
  defaultTurn?: MockLlmTurnSource;
  matchers?: readonly MockLlmMatcher[];
}

export interface ExtractedToolResult {
  readonly callId: string;
  readonly name?: string;
  readonly output: string;
  readonly isError: boolean;
  readonly exitCode: number | null;
  readonly dialect: MockLlmDialect;
  readonly requestSeq: number;
}

export interface HubCallRecord {
  readonly id: number;
  readonly session_id: number;
  readonly command: string;
  readonly args: string;
  readonly ok: number;
  readonly error_code: string | null;
  readonly result: string;
  readonly created_at: number;
}

export interface HubToolSuccessSpec {
  readonly callId: string;
  readonly expectedSubstrings?: readonly string[];
  readonly forbiddenSubstrings?: readonly string[];
  readonly dbPath?: string;
  readonly expectedCommand?: string;
  readonly sessionId?: number;
  readonly matchDbResult?: boolean;
}

export interface RecordedLlmRequest {
  seq: number;
  receivedAt: number;
  method: string;
  path: string;
  dialect: MockLlmDialect | "unknown";
  headers: Readonly<Record<string, string>>;
  body: unknown;
  rawBytes: number;
  truncated: boolean;
}

export interface MockLlmServerOptions {
  script?: MockLlmScript;
  maxRecordedRequests?: number;
  maxRequestBodyBytes?: number;
}

export interface MockLlmServer {
  readonly url: string;
  readonly port: number;
  setScript(script: MockLlmScript): void;
  openGate(name: string): void;
  requests(filter?: { dialect?: MockLlmDialect }): readonly RecordedLlmRequest[];
  clearRequests(): void;
  waitForRequests(
    count: number,
    options?: {
      timeoutMs?: number;
      dialect?: MockLlmDialect;
      predicate?: (req: RecordedLlmRequest) => boolean;
    },
  ): Promise<readonly RecordedLlmRequest[]>;
  close(): Promise<void>;
}

export type VendorEndpointSupport = "full" | "unsupported_protocol";

export interface ProvisionVendorInput {
  homeDir: string;
  mockBaseUrl: string;
  model?: string;
}

export interface ProvisionedVendorConfig {
  env: Readonly<Record<string, string>>;
  configFiles: readonly string[];
  model: string;
}

export interface VendorMockAdapter {
  readonly vendor: AgentVendor;
  readonly support: VendorEndpointSupport;
  readonly dialect: MockLlmDialect | null;
  readonly defaultModel: string;
  readonly reason: string;
  provision(input: ProvisionVendorInput): ProvisionedVendorConfig;
}

export interface RealCliProbeStatus {
  vendor: AgentVendor;
  support: VendorEndpointSupport;
  installed: boolean;
  executablePath: string | null;
  reason: string;
}

export interface IsolatedHomeConfig {
  rootDir: string;
  homeDir: string;
  dataDir: string;
  workDir: string;
  env: Record<string, string>;
  cleanup(): Promise<void>;
}

export interface PrefixDiff {
  fromIndex: number;
  toIndex: number;
  field: "system" | "tools" | "cache_key" | "messages";
  detail: string;
  firstMessageDiffIndex?: number;
}

export interface PrefixStabilityResult {
  stable: boolean;
  dialect: MockLlmDialect | "unknown";
  checkedPairs: number;
  diffs: readonly PrefixDiff[];
}

export interface NormalizedModelContext {
  dialect: MockLlmDialect | "unknown";
  model: string | null;
  system: string;
  toolNames: readonly string[];
  messages: readonly { role: string; text: string }[];
}

export interface NormalizedDriverEvent {
  type: string;
  keys: readonly string[];
  summary: string;
}

export interface JsonSchemaTreeDiff {
  added: readonly string[];
  removed: readonly string[];
  changed: readonly string[];
}

export interface CodexProtocolFieldRule {
  /** Dot-separated path of property names or union discriminators (e.g. "turn.status", "item[commandExecution].command"). */
  readonly path: string;
  /** Enum values that Bellwood depends on remaining present at this field path. */
  readonly requiredEnumValues?: readonly string[];
}

export interface CodexProtocolContract {
  readonly clientRequests: readonly string[];
  readonly serverNotifications: Readonly<Record<string, readonly CodexProtocolFieldRule[]>>;
  readonly serverRequests: Readonly<Record<string, readonly CodexProtocolFieldRule[]>>;
  readonly responseFiles: Readonly<Record<string, readonly CodexProtocolFieldRule[]>>;
}

export interface SchemaDriftIssue {
  readonly surface: "clientRequest" | "serverNotification" | "serverRequest" | "responseFile" | "schemaFile";
  readonly target: string;
  readonly reason: string;
}

export interface SchemaDriftOptions {
  readonly baselineDir: string;
  readonly currentDir: string;
  readonly contract?: CodexProtocolContract;
}

export interface SchemaDriftEvaluation {
  breaking: boolean;
  exitCode: 0 | 1;
  summary: string;
  diff: JsonSchemaTreeDiff;
  breakingIssues?: readonly SchemaDriftIssue[];
  additiveChanges?: readonly string[];
  untrackedChanges?: readonly string[];
}

export interface SupervisorLaunchOptions {
  /** Defaults to "auto" (uses supervisor-runner.exe on win32 when available, direct node spawn otherwise). */
  readonly mode?: "auto" | "supervisor" | "direct";
  readonly runnerPath?: string;
  readonly winHelpersDir?: string;
  /** Pass null to omit --manifest, or a path to verify a specific runtime-manifest.json. */
  readonly manifestPath?: string | null;
  readonly extraEnvs?: Readonly<Record<string, string>>;
}

export interface RealCliDaemonOptions {
  vendor: AgentVendor;
  script?: MockLlmScript;
  model?: string;
  persona?: string;
  workDir?: string;
  executablePath?: string;
  daemonEnv?: Readonly<Record<string, string>>;
  supervisor?: SupervisorLaunchOptions;
}

export interface StartSideChatHandleResult {
  readonly status: number;
  readonly workerId?: number;
  readonly conversationId?: number;
  readonly initialMessageId?: number;
  readonly error?: string;
}

export interface RealCliSessionHandle {
  readonly vendor: AgentVendor;
  readonly model: string;
  readonly mock: MockLlmServer;
  readonly isolated: IsolatedHomeConfig;
  readonly daemon: RunningDaemon;
  readonly client: Client;
  readonly pmId: number;
  readonly conversationId: number;
  readonly supervised: boolean;
  readonly daemonPid: number | null;
  readonly supervisorLogPath: string | null;
  /** Recorded mock requests belonging to this PM session, excluding background catalog and vendor auxiliary turns. */
  pmRequests(): readonly RecordedLlmRequest[];
  waitForPmRequests(count: number, options?: { timeoutMs?: number }): Promise<readonly RecordedLlmRequest[]>;
  sendAndWait(text: string, options?: { timeoutMs?: number }): Promise<{ messageId: number; replies: readonly string[] }>;
  sendToConversationAndWait(
    conversationId: number,
    text: string,
    options?: { timeoutMs?: number },
  ): Promise<{ messageId: number; replies: readonly string[] }>;
  startSideChat(options?: { title?: string; initialText?: string }): Promise<StartSideChatHandleResult>;
  submitRouterCommand(options: {
    text: string;
    vendor?: AgentVendor;
    model?: string;
    effort?: string | null;
    timeoutMs?: number;
  }): Promise<RouterCommandRecord>;
  readHubCalls(filter?: { sessionId?: number; command?: string }): readonly HubCallRecord[];
  restartDaemon(): Promise<void>;
  close(): Promise<void>;
}
