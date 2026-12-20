import {
  PROTOCOL_VERSION,
  RequestError,
  methods,
  type InitializeResponse,
  type McpServer,
  type SessionConfigOption,
  type SessionModeState,
  type SystemPrompt,
} from "@agentclientprotocol/sdk/unstable";
import { personaSeenAtStart } from "../../../daemon/driver/persona-note.ts";
import { PRODUCT_NAME, vendorFailureOf, type AgentSessionRow } from "../../../shared/index.ts";
import type { AcpDriverHost, AcpProc, AcpSessionState, AcpSystemPromptInjection } from "./driver-state.ts";
import {
  acpErrorDetail,
  activeModelFromConfigOptions,
  defaultIsAcpSessionNotFoundError,
  findModelConfigOption,
  flattenConfigSelectOptions,
  readAcpSystemPrompt,
  resolveEffortConfigUpdate,
  resolveModelConfigDecision,
} from "./protocol.ts";
import { closeOpenTools, flushTextBuffer } from "./turn-stream.ts";
import type { AcpConfigOptionsConfig, AcpLaunchContext } from "./types.ts";

export type AcpContinuationStage = "resume" | "load";

export interface AcpContinuationLifecycle {
  readonly procClosing: boolean;
  readonly streamEnded: boolean;
  readonly childExited: boolean;
  readonly shuttingDown: boolean;
  readonly stopRequested: boolean;
  readonly sessionEnded: boolean;
  readonly aborted?: boolean;
}

export interface AcpContinuationFallbackInput {
  readonly stage: AcpContinuationStage;
  readonly error: unknown;
  readonly lifecycle: AcpContinuationLifecycle;
  readonly supportsLoadSession: boolean;
  readonly fallbackToNewOnFailure: boolean;
  readonly isSessionNotFound: (error: unknown) => boolean;
}

export type AcpContinuationFailReason =
  | "lifecycle_ended"
  | "cancelled"
  | "auth_required"
  | "non_rpc_error"
  | "not_recoverable";

export type AcpContinuationDecision =
  | { readonly kind: "load_session"; readonly reason: string }
  | { readonly kind: "new_session"; readonly reason: string }
  | { readonly kind: "fail"; readonly reason: AcpContinuationFailReason };

/**
 * Precondition: init is the InitializeResponse returned by the ACP agent.
 * Postcondition: returns true when the agent advertises session/load via either agentCapabilities.loadSession or agentCapabilities.sessionCapabilities.load, and false otherwise.
 */
export function supportsAcpLoadSession(init: InitializeResponse): boolean {
  const caps = init.agentCapabilities?.sessionCapabilities;
  return init.agentCapabilities?.loadSession === true || Boolean(caps && "load" in caps && caps.load);
}

/**
 * Precondition: input describes a failed session/resume or session/load attempt along with the current process and session lifecycle flags.
 * Postcondition: returns fail(lifecycle_ended) when the process is closing/exited or the session is stopping/ended/shutting down/aborted; fail(cancelled) on JSON-RPC -32800 or AbortError; fail(auth_required) on JSON-RPC -32000; fail(non_rpc_error) when error is not a RequestError; load_session when stage is "resume" and supportsLoadSession is true; new_session when fallbackToNewOnFailure is true and the error is -32601 or matches isSessionNotFound; and fail(not_recoverable) otherwise.
 */
export function decideAcpContinuationFallback(input: AcpContinuationFallbackInput): AcpContinuationDecision {
  const { error, lifecycle } = input;
  if (Object.values(lifecycle).some(Boolean)) return { kind: "fail", reason: "lifecycle_ended" };
  if (error instanceof Error && error.name === "AbortError") return { kind: "fail", reason: "cancelled" };
  if (!(error instanceof RequestError)) return { kind: "fail", reason: "non_rpc_error" };
  if (error.code === -32800) return { kind: "fail", reason: "cancelled" };
  if (error.code === -32000) return { kind: "fail", reason: "auth_required" };
  const failureKind = vendorFailureOf(acpErrorDetail(error))?.kind;
  if (failureKind === "auth" || failureKind === "account_blocked") return { kind: "fail", reason: "auth_required" };
  if (input.stage === "resume" && input.supportsLoadSession) return { kind: "load_session", reason: error.message };
  if (input.fallbackToNewOnFailure && (error.code === -32601 || input.isSessionNotFound(error))) {
    return { kind: "new_session", reason: error.message };
  }
  return { kind: "fail", reason: "not_recoverable" };
}

interface AcpSessionParams {
  mcpServers: McpServer[];
  additionalDirectories: string[] | undefined;
  sessionMeta: Record<string, unknown> | undefined;
  injection: AcpSystemPromptInjection;
  supportsNativeSystemPrompt: boolean;
  nativeSystemPrompt: SystemPrompt | undefined;
}

interface OpenedAcpSession {
  sessionId: string;
  modes: SessionModeState | null;
  configOptions: SessionConfigOption[];
  resumed: boolean;
}

export interface AcpConfigApplyResult {
  readonly modelEstablished: boolean;
  readonly appliedModel: string | null;
}

const MAX_LISTED_MODEL_FALLBACK_ATTEMPTS = 3;

function finishAbortedHandshake(host: AcpDriverHost, st: AcpSessionState, proc: AcpProc): boolean {
  if (proc.streamEnded || st.proc !== proc) return true;
  if (proc.closing !== null) {
    proc.resolveReady({ kind: "closed", reason: proc.closing });
    return true;
  }
  if (st.stopRequested) {
    host.sigintForInterrupt(st, proc);
    proc.resolveReady({ kind: "closed", reason: "interrupt" });
    return true;
  }
  if (host.isShuttingDown()) {
    proc.resolveReady({ kind: "closed", reason: "shutdown" });
    return true;
  }
  if (st.ended) {
    proc.resolveReady({ kind: "closed", reason: "idle" });
    return true;
  }
  return false;
}

async function sleepHandshakeRetry(delayMs: number, proc: AcpProc): Promise<void> {
  if (delayMs <= 0) return;
  const { child } = proc;
  if ("main" in child) {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([child.main, new Promise<void>((resolve) => { timer = setTimeout(resolve, delayMs); })]);
    clearTimeout(timer);
    return;
  }
  await new Promise<void>((resolve) => {
    const cleanup = () => {
      clearTimeout(timer);
      child.off("exit", onDone);
      child.off("close", onDone);
    };
    const onDone = () => {
      cleanup();
      resolve();
    };
    const timer = setTimeout(onDone, delayMs);
    child.once("exit", onDone);
    child.once("close", onDone);
  });
}

export async function runAcpHandshake(
  host: AcpDriverHost,
  st: AcpSessionState,
  proc: AcpProc,
  launchCtx: AcpLaunchContext,
): Promise<void> {
  const { row, files } = launchCtx;
  try {
    const init = await initializeAndAuthenticate(host, proc, launchCtx);
    const params = buildSessionParams(host, init, launchCtx);
    let opened = await openAcpSession(host, st, proc, init, row, params);

    const configureOpenedSession = async (session: OpenedAcpSession): Promise<AcpConfigApplyResult> => {
      proc.acpSessionId = session.sessionId;
      proc.modes = session.modes;
      proc.configOptions = session.configOptions;
      await applyDefaultMode(host, proc, init, launchCtx, session);
      // Switching the model can return a new list of effort options.
      return applyAcpConfigOptions(
        proc,
        session.sessionId,
        row,
        host.config.configOptions,
        (message) => host.logSession(st.id, message),
      );
    };

    let configResult = await configureOpenedSession(opened);
    const retryCfg = host.config.configOptions?.emptyModelRetry;
    if (retryCfg && !configResult.modelEstablished) {
      if (opened.resumed) {
        if (finishAbortedHandshake(host, st, proc)) return;
        host.logSession(
          st.id,
          `ACP 恢复会话 ${opened.sessionId} 未获得有效模型配置，中止本次握手以保留会话历史`,
        );
      } else {
        for (let attempt = 1; attempt <= retryCfg.maxRetries; attempt++) {
          if (finishAbortedHandshake(host, st, proc)) return;
          host.logSession(
            st.id,
            `ACP 握手未获得有效模型配置，${retryCfg.delayMs}ms 后重试新建会话（${attempt}/${retryCfg.maxRetries}）`,
          );
          await sleepHandshakeRetry(retryCfg.delayMs, proc);
          if (finishAbortedHandshake(host, st, proc)) return;
          if (init.agentCapabilities?.sessionCapabilities?.close) {
            await proc.acpConn.agent.request(methods.agent.session.close, { sessionId: opened.sessionId }).catch(() => {});
          }
          if (finishAbortedHandshake(host, st, proc)) return;
          opened = await createFreshAcpSession(proc, row, params);
          configResult = await configureOpenedSession(opened);
          if (configResult.modelEstablished) break;
        }
      }
      if (!configResult.modelEstablished) {
        if (finishAbortedHandshake(host, st, proc)) return;
        throw new Error("ACP handshake failed to establish a valid model configuration");
      }
    }

    if (finishAbortedHandshake(host, st, proc)) return;

    st.hasConversation = true;
    if (!params.supportsNativeSystemPrompt && params.injection !== "never") proc.reinjectPromptFile = files.promptFile;
    if (
      !params.supportsNativeSystemPrompt &&
      (params.injection === "every_process_first_turn" ||
        (params.injection === "first_turn_new_session" && !opened.resumed))
    ) {
      proc.pendingSystemPromptBlock = readAcpSystemPrompt(
        files.promptFile,
        host.config.session?.formatSystemPrompt,
      );
    }

    markHandshakeReady(host, st, proc, params.injection, opened, configResult.appliedModel);
  } catch (error) {
    failHandshake(host, st, proc, error);
  }
}

async function initializeAndAuthenticate(
  host: AcpDriverHost,
  proc: AcpProc,
  launchCtx: AcpLaunchContext,
): Promise<InitializeResponse> {
  const clientInfo = host.config.clientInfo ?? { name: PRODUCT_NAME, version: "0.0.0" };
  const init = await proc.acpConn.agent.request(methods.agent.initialize, {
    protocolVersion: PROTOCOL_VERSION,
    clientInfo,
    clientCapabilities: host.clientCapabilities(),
  });
  proc.initResponse = init;

  const authCfg = host.config.authenticate;
  const shouldAuth =
    typeof authCfg?.enabled === "function"
      ? authCfg.enabled(init, launchCtx)
      : Boolean(authCfg?.enabled);
  if (shouldAuth) {
    const authMethods = init.authMethods ?? [];
    const methodId = authCfg?.selectMethodId
      ? authCfg.selectMethodId(authMethods, init, launchCtx)
      : authCfg?.preferredMethodId && authMethods.some((m) => m.id === authCfg.preferredMethodId)
        ? authCfg.preferredMethodId
        : (authCfg?.preferredMethodId ?? authMethods[0]?.id ?? null);
    if (methodId !== null) {
      await proc.acpConn.agent.request(methods.agent.authenticate, { methodId });
    }
  }
  return init;
}

function buildSessionParams(
  host: AcpDriverHost,
  init: InitializeResponse,
  launchCtx: AcpLaunchContext,
): AcpSessionParams {
  const { row, files } = launchCtx;
  const mcpServersCfg = host.config.session?.mcpServers;
  const mcpServers: McpServer[] =
    typeof mcpServersCfg === "function"
      ? [...mcpServersCfg(launchCtx)]
      : mcpServersCfg
        ? [...mcpServersCfg]
        : [];
  const extraDirs = host.config.session?.extraAdditionalDirectories?.(launchCtx) ?? [];
  const mergedDirs: string[] = [];
  const seenDirs = new Set<string>();
  for (const dir of [...row.addDirs, ...extraDirs]) {
    const trimmed = dir.trim();
    if (trimmed === "" || trimmed === row.cwd || seenDirs.has(trimmed)) continue;
    seenDirs.add(trimmed);
    mergedDirs.push(trimmed);
  }
  // Only sent when the agent advertises sessionCapabilities.additionalDirectories; others reply -32602.
  const additionalDirectories =
    mergedDirs.length > 0 && init.agentCapabilities?.sessionCapabilities?.additionalDirectories
      ? mergedDirs
      : undefined;
  const sessionMeta = host.config.session?.sessionMeta?.(launchCtx);

  const injection = host.systemPromptInjection();
  const supportsNativeSystemPrompt = Boolean(
    host.config.session?.preferNativeSystemPrompt &&
      init.agentCapabilities?.sessionCapabilities?.systemPrompt,
  );
  let nativeSystemPrompt: SystemPrompt | undefined;
  if (supportsNativeSystemPrompt && injection !== "never") {
    const rawText = readAcpSystemPrompt(files.promptFile, (s) => s);
    if (rawText) {
      nativeSystemPrompt = { mode: "append", content: [{ type: "text", text: rawText }] };
    }
  }
  return { mcpServers, additionalDirectories, sessionMeta, injection, supportsNativeSystemPrompt, nativeSystemPrompt };
}

function sessionExtras(params: AcpSessionParams): {
  additionalDirectories?: string[];
  systemPrompt?: SystemPrompt;
  _meta?: Record<string, unknown>;
} {
  return {
    ...(params.additionalDirectories ? { additionalDirectories: params.additionalDirectories } : {}),
    ...(params.nativeSystemPrompt ? { systemPrompt: params.nativeSystemPrompt } : {}),
    ...(params.sessionMeta && Object.keys(params.sessionMeta).length > 0 ? { _meta: params.sessionMeta } : {}),
  };
}

async function createFreshAcpSession(
  proc: AcpProc,
  row: AgentSessionRow,
  params: AcpSessionParams,
): Promise<OpenedAcpSession> {
  const created = await proc.acpConn.agent.request(methods.agent.session.new, {
    cwd: row.cwd,
    mcpServers: params.mcpServers,
    ...sessionExtras(params),
  });
  return {
    sessionId: created.sessionId,
    modes: created.modes ?? null,
    configOptions: [...(created.configOptions ?? [])],
    resumed: false,
  };
}

async function openAcpSession(
  host: AcpDriverHost,
  st: AcpSessionState,
  proc: AcpProc,
  init: InitializeResponse,
  row: AgentSessionRow,
  params: AcpSessionParams,
): Promise<OpenedAcpSession> {
  const wantResume = proc.resume && row.vendorSessionId.trim() !== "";
  const continued = wantResume ? await continueSavedSession(host, st, proc, init, row, params) : null;
  if (continued) return continued;
  return createFreshAcpSession(proc, row, params);
}

async function continueSavedSession(
  host: AcpDriverHost,
  st: AcpSessionState,
  proc: AcpProc,
  init: InitializeResponse,
  row: AgentSessionRow,
  params: AcpSessionParams,
): Promise<OpenedAcpSession | null> {
  const continuation = host.config.continuation;
  const modeSetting = continuation?.mode ?? "auto";
  const useResumeRpc =
    modeSetting === "resume" ||
    (modeSetting === "auto" && Boolean(init.agentCapabilities?.sessionCapabilities?.resume));
  const fallback = (stage: AcpContinuationStage, error: unknown) => {
    const decision = decideAcpContinuationFallback({
      stage,
      error,
      supportsLoadSession: supportsAcpLoadSession(init),
      fallbackToNewOnFailure: continuation?.fallbackToNewOnFailure !== false,
      isSessionNotFound: host.config.errors?.isSessionNotFoundError ?? defaultIsAcpSessionNotFoundError,
      lifecycle: {
        procClosing: proc.closing !== null,
        streamEnded: proc.streamEnded,
        childExited: proc.child.exitCode !== null || proc.child.signalCode !== null,
        shuttingDown: host.isShuttingDown(),
        stopRequested: st.stopRequested,
        sessionEnded: st.ended,
      },
    });
    if (decision.kind === "fail") throw error;
    const next = decision.kind === "load_session" ? "session/load" : "session/new";
    host.logSession(st.id, `ACP session/${stage} 恢复会话 ${row.vendorSessionId} 失败（${decision.reason}），回退 ${next}`);
    return decision.kind;
  };

  if (useResumeRpc) {
    try {
      const resumed = await proc.acpConn.agent.request(methods.agent.session.resume, {
        sessionId: row.vendorSessionId,
        cwd: row.cwd,
        mcpServers: params.mcpServers,
        ...sessionExtras(params),
      });
      return {
        sessionId: row.vendorSessionId,
        modes: resumed.modes ?? null,
        configOptions: [...(resumed.configOptions ?? [])],
        resumed: true,
      };
    } catch (error) {
      if (fallback("resume", error) === "new_session") return null;
    }
  }
  try {
    return await loadSavedSession(host, st, proc, row, params, continuation?.swallowReplayOnLoad !== false);
  } catch (error) {
    fallback("load", error);
    return null;
  }
}

async function loadSavedSession(
  host: AcpDriverHost,
  st: AcpSessionState,
  proc: AcpProc,
  row: AgentSessionRow,
  params: AcpSessionParams,
  swallowReplay: boolean,
): Promise<OpenedAcpSession> {
  proc.swallowingReplay = swallowReplay;
  try {
    const loaded = await proc.acpConn.agent.request(methods.agent.session.load, {
      sessionId: row.vendorSessionId,
      cwd: row.cwd,
      mcpServers: params.mcpServers,
      ...sessionExtras(params),
    });
    // Let replay notifications queued from the same stdout chunk run before replay swallowing ends.
    await Promise.resolve();
    await Promise.resolve();
    if (!swallowReplay) {
      const replayAt = Date.now();
      flushTextBuffer(host, st, proc, replayAt);
      closeOpenTools(host, st, proc, replayAt);
    }
    return {
      sessionId: row.vendorSessionId,
      modes: loaded.modes ?? null,
      configOptions: [...(loaded.configOptions ?? [])],
      resumed: true,
    };
  } finally {
    proc.swallowingReplay = false;
  }
}

async function applyDefaultMode(
  host: AcpDriverHost,
  proc: AcpProc,
  init: InitializeResponse,
  launchCtx: AcpLaunchContext,
  opened: OpenedAcpSession,
): Promise<void> {
  const { modes, sessionId } = opened;
  const modeCfg = host.config.session?.defaultModeId;
  const targetModeId =
    typeof modeCfg === "function"
      ? modeCfg({
          row: launchCtx.row,
          files: launchCtx.files,
          resumed: opened.resumed,
          sessionId,
          init,
          modes,
          configOptions: proc.configOptions,
          ...(proc.readonlyMode === undefined ? {} : { readonlyMode: proc.readonlyMode }),
        })
      : (modeCfg ?? null);
  if (targetModeId) await applyAcpMode(proc, sessionId, modes, targetModeId);
}

type AcpConfigSession = Pick<AcpProc, "acpConn" | "configOptions">;

async function applyAcpMode(proc: AcpConfigSession, sessionId: string, modes: SessionModeState | null, targetModeId: string): Promise<boolean> {
  if (modes && modes.availableModes.some((m) => m.id === targetModeId)) {
    if (modes.currentModeId !== targetModeId) {
      await proc.acpConn.agent.request(methods.agent.session.setMode, { sessionId, modeId: targetModeId });
    }
    return true;
  }
  // Agents that dropped the legacy modes field expose the mode as a config option instead.
  const modeOption = proc.configOptions.find((o) => o.type === "select" && (o.category === "mode" || o.id === "mode"));
  if (
    modeOption?.type === "select" &&
    flattenConfigSelectOptions(modeOption).some((c) => c.value === targetModeId)
  ) {
    if (modeOption.currentValue !== targetModeId) await setConfigOption(proc, sessionId, modeOption.id, targetModeId);
    return true;
  }
  return false;
}

async function setConfigOption(proc: AcpConfigSession, sessionId: string, configId: string, value: string): Promise<void> {
  const res = await proc.acpConn.agent.request(methods.agent.session.setConfigOption, {
    sessionId,
    configId,
    value,
  });
  if (Array.isArray(res.configOptions)) {
    proc.configOptions = [...res.configOptions];
  }
}

function hasValidActiveModel(
  options: readonly SessionConfigOption[],
  cfg: AcpConfigOptionsConfig | undefined,
): boolean {
  const option = findModelConfigOption(options, cfg);
  if (option?.type !== "select") return false;
  const current = option.currentValue.trim();
  if (current === "") return false;
  const choices = flattenConfigSelectOptions(option);
  if (choices.length === 0) return true;
  return choices.some((c) => c.value === current || c.value.toLowerCase() === current.toLowerCase());
}

export async function applyAcpConfigOptions(
  proc: AcpConfigSession,
  sessionId: string,
  preferences: Pick<AgentSessionRow, "model" | "effort">,
  cfg: AcpConfigOptionsConfig | undefined,
  log: (message: string) => void,
): Promise<AcpConfigApplyResult> {
  const rawRequestedModel = preferences.model?.trim() || null;
  const { model, effort } = cfg?.normalizeModelAndEffort?.({ ...preferences, options: proc.configOptions }) ?? preferences;
  const decision = resolveModelConfigDecision(model, proc.configOptions, cfg, effort);
  if (decision.kind === "fallback") {
    log(`ACP 模型 ${decision.requested} 不在候选列表中，回退到 ${decision.fallbackValue ?? "会话默认模型"}`);
  } else if (decision.kind === "update" && !model?.trim()) {
    log(`ACP 会话当前模型为空或无效，切换到 ${decision.value}`);
  }
  const apply = async (update: { configId: string; value: string } | null): Promise<boolean> => {
    if (!update) return false;
    try {
      await setConfigOption(proc, sessionId, update.configId, update.value);
      return true;
    } catch (error) {
      if (!(error instanceof RequestError && error.code === -32602)) throw error;
      log(`ACP 拒绝了 ${update.configId}=${update.value}，沿用会话当前设置`);
      return false;
    }
  };

  const triedModels = new Set<string>();
  let appliedModel: string | null = null;
  const tryModel = async (configId: string, value: string): Promise<boolean> => {
    const key = value.trim().toLowerCase();
    if (!key || triedModels.has(key)) return false;
    triedModels.add(key);
    if (await apply({ configId, value: value.trim() })) {
      appliedModel = value.trim();
      return true;
    }
    return false;
  };

  const primaryUpdate = decision.kind === "update" ? decision : decision.kind === "fallback" ? decision.update : null;
  if (primaryUpdate) {
    await tryModel(primaryUpdate.configId, primaryUpdate.value);
  }

  if (appliedModel === null && !hasValidActiveModel(proc.configOptions, cfg)) {
    const option = findModelConfigOption(proc.configOptions, cfg);
    const choices = flattenConfigSelectOptions(option);
    const targetConfigId = option?.id ?? cfg?.modelOptionIds?.[0] ?? "model";

    if (option && choices.length > 0) {
      const preferred = cfg?.fallbackModelValue?.(option, proc.configOptions)?.trim() || null;
      const candidates = [
        ...(preferred ? choices.filter((c) => c.value.toLowerCase() === preferred.toLowerCase()) : []),
        ...choices,
      ];
      let attempts = 0;
      for (const choice of candidates) {
        if (choice.value.trim() === "") continue;
        if (triedModels.has(choice.value.trim().toLowerCase())) continue;
        attempts += 1;
        if (await tryModel(option.id, choice.value) || attempts >= MAX_LISTED_MODEL_FALLBACK_ATTEMPTS) break;
      }
    } else if (cfg?.allowModelUpdateWhenUnlisted) {
      const unlistedCandidates = cfg.unlistedModelCandidates
        ? cfg.unlistedModelCandidates({ requestedModel: rawRequestedModel, normalizedModel: model, effort })
        : rawRequestedModel
          ? [rawRequestedModel]
          : [];
      for (const candidate of unlistedCandidates) {
        if (await tryModel(targetConfigId, candidate)) break;
      }
      if (appliedModel === null && !hasValidActiveModel(proc.configOptions, cfg) && cfg.defaultModel) {
        const defaultModel = (await cfg.defaultModel().catch(() => null))?.trim() || null;
        if (defaultModel) {
          log(`ACP 握手未返回可用模型列表，尝试使用默认模型 ${defaultModel}`);
          if (!(await tryModel(targetConfigId, defaultModel)) && cfg.unlistedModelCandidates) {
            for (const candidate of cfg.unlistedModelCandidates({
              requestedModel: defaultModel,
              normalizedModel: defaultModel,
              effort,
            })) {
              if (await tryModel(targetConfigId, candidate)) break;
            }
          }
        }
      }
    }
  }

  await apply(resolveEffortConfigUpdate(effort, proc.configOptions, cfg));
  return {
    modelEstablished: appliedModel !== null || hasValidActiveModel(proc.configOptions, cfg),
    appliedModel,
  };
}

function markHandshakeReady(
  host: AcpDriverHost,
  st: AcpSessionState,
  proc: AcpProc,
  injection: AcpSystemPromptInjection,
  opened: OpenedAcpSession,
  appliedModel: string | null = null,
): void {
  if (proc.streamEnded || !host.completeHandshake(st, proc)) return;
  host.clearTimer(st, "startTimer");
  st.resumeHint = true;
  host.markHealthy(st.id);

  const rebaked =
    injection === "every_process_first_turn" ||
    !opened.resumed ||
    Boolean(host.config.continuation?.rebakesPersonaOnResume);
  const seen = personaSeenAtStart(st, host.row(st), proc.personaLaunched, rebaked);
  host.setPersonaSeen(st, seen);

  const at = Date.now();
  host.update(st, { vendorSessionId: opened.sessionId, status: "running", lastEventAt: at });
  const activeModel = activeModelFromConfigOptions(proc.configOptions, host.config.configOptions) ?? appliedModel;
  host.emit(st.id, {
    type: "session.started",
    resumed: opened.resumed,
    model: activeModel,
    tools: [],
    at,
  });
  proc.resolveReady({ kind: "ok" });
}

function failHandshake(host: AcpDriverHost, st: AcpSessionState, proc: AcpProc, error: unknown): void {
  if (finishAbortedHandshake(host, st, proc)) return;
  const rawDetail = acpErrorDetail(error);
  const detail =
    error instanceof RequestError && error.code === -32000 && !/auth/i.test(rawDetail)
      ? `auth_required: ${rawDetail}`
      : rawDetail;
  proc.resolveReady({
    kind: "failed",
    exitCode: proc.child.exitCode,
    signal: proc.child.signalCode,
    stderr: proc.stderr,
    timedOut: proc.startTimedOut,
    errorMessage: detail,
  });
  if (!proc.child.stdin.destroyed && !proc.child.stdin.writableEnded) {
    proc.child.stdin.end();
  }
  host.forceKillProc(st, proc);
}
