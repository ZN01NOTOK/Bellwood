import { realpathSync } from "node:fs";
import type {
  AnyMessage,
  ClientCapabilities,
  ClientConnection,
  InitializeResponse,
  SessionConfigOption,
  SessionModeState,
} from "@agentclientprotocol/sdk/unstable";
import type { BaseBatch, BaseProc, BaseSessionState, StartupOutcome } from "../../../daemon/driver/base-driver.ts";
import type { ReadonlyEnforcementMode } from "../../../daemon/driver/write-scope.ts";
import type { ComposerCommand, ReadonlyPolicy, TokenUsage } from "../../../shared/index.ts";
import type { SessionDriverHost } from "../session-driver.ts";
import type { AcpDriverConfig, AcpTrackedToolCall } from "./types.ts";

export const ZERO_USAGE: TokenUsage = {
  input: 0,
  cacheRead: 0,
  cacheWrite: 0,
  output: 0,
  context: 0,
};

export function realpathOrSelf(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

export interface AcpBatch extends BaseBatch {
  userBlocks: Array<{ type: "text"; text: string }>;
  hasPreambleBlock?: true;
}

export interface AcpDeniedPermission {
  tool: string;
  readonly: boolean;
  preDenyTextBufferLen: number;
}

export interface AcpProc extends BaseProc<StartupOutcome> {
  acpConn: ClientConnection;
  acpReadableController: ReadableStreamDefaultController<AnyMessage> | null;
  streamEnded: boolean;
  processScope: string;
  readonlyPolicy: ReadonlyPolicy | null;
  readonlyMode?: ReadonlyEnforcementMode;
  initResponse: InitializeResponse | null;
  acpSessionId: string | null;
  modes: SessionModeState | null;
  configOptions: SessionConfigOption[];
  swallowingReplay: boolean;
  pendingSystemPromptBlock: string | null;
  reinjectPromptFile: string | null;
  baseUsage: TokenUsage;
  latestContextUsed: number | null;
  lastUsageUsed: number | null;
  turnSeq: number;
  textSegmentSeq: number;
  standaloneReply: { messageKey: string | number | null; text: string; bytes: number } | null;
  deniedPermission: AcpDeniedPermission | null;
  thinkingSeq: number;
  checklistSeq: number;
  textBuffer: string;
  textBufferBytes: number;
  textMessageId: string | null;
  inThinkingRun: boolean;
  activeTools: Map<string, AcpTrackedToolCall>;
  backgroundReceipts?: Map<string, string>;
  bgTextFlushTimer: NodeJS.Timeout | null;
  onPromptWritten: (() => void) | null;
}

export interface AcpSessionState extends BaseSessionState<AcpProc, AcpBatch> {
  hasConversation: boolean;
  cancelSent: boolean;
  cachedCommands: ComposerCommand[] | null;
  reinjectPending: boolean;
}

export type AcpSystemPromptInjection = NonNullable<NonNullable<AcpDriverConfig["session"]>["systemPromptInjection"]>;

export interface AcpDriverHost extends SessionDriverHost<AcpProc, AcpBatch, AcpSessionState> {
  readonly config: AcpDriverConfig;
  systemPromptInjection(): AcpSystemPromptInjection;
  clientCapabilities(): ClientCapabilities;
  reinjectAfterCompaction(st: AcpSessionState, proc: AcpProc): void;
}
