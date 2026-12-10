import { RequestError, methods } from "@agentclientprotocol/sdk/unstable";
import { clearKillTimer } from "../../../daemon/driver/base-driver.ts";
import type { AgentSessionPatch, DriverEvent } from "../../../shared/index.ts";
import { ZERO_USAGE, type AcpBatch, type AcpDriverHost, type AcpProc, type AcpSessionState } from "./driver-state.ts";
import { buildAcpPromptBlocks, classifyAcpTurnError, mergeAcpPromptUsage } from "./protocol.ts";
import { clearAcpBackgroundTasks, closeOpenTools, collectInterruptedTools, flushTextBuffer } from "./turn-stream.ts";

interface AcpTurnOutcome {
  ok: boolean;
  interrupted: boolean;
  interruptedTools: readonly string[];
  durationMs: number;
  usage?: Parameters<typeof mergeAcpPromptUsage>[2];
  error?: { subtype: string; message: string };
  at: number;
}

export async function runAcpPromptTurn(
  host: AcpDriverHost,
  st: AcpSessionState,
  proc: AcpProc,
  batch: AcpBatch,
  acpSessionId: string,
  promptBlocks: ReturnType<typeof buildAcpPromptBlocks>,
  startedAt: number,
): Promise<void> {
  try {
    const classifyReply = host.config.errors?.classifyStandaloneReply;
    proc.standaloneReply = classifyReply ? { messageKey: null, text: "", bytes: 0 } : null;
    const checkOutcome = host.config.watchPromptOutcome?.({ sessionId: acpSessionId }) ?? null;
    const res = await proc.acpConn.agent.request(methods.agent.session.prompt, {
      sessionId: acpSessionId,
      prompt: promptBlocks,
    });
    // Let streamed session/update notifications from the same chunk land before the turn ends.
    await Promise.resolve();
    await Promise.resolve();
    if (proc.streamEnded || st.proc !== proc) return;
    const watchedError = checkOutcome && res.stopReason === "end_turn"
      ? await checkOutcome(res).catch(() => null)
      : null;
    if (proc.streamEnded || st.proc !== proc) return;

    const at = Date.now();
    const interruptedTools = collectInterruptedTools(proc, st.background.descriptions());
    host.markProcessing(st, batch, at);
    flushTextBuffer(host, st, proc, at);
    closeOpenTools(host, st, proc, at);

    const vendorError = watchedError ?? (
      proc.standaloneReply && (res.stopReason === "end_turn" || res.stopReason === "max_tokens")
        ? classifyReply?.(proc.standaloneReply.text) ?? null
        : null
    );
    const interrupted =
      res.stopReason === "cancelled" || st.turnInterrupted || st.stopRequested;
    const permissionAbortError =
      !interrupted &&
      res.stopReason === "end_turn" &&
      vendorError === null &&
      proc.deniedPermission !== null
        ? {
            subtype: "tool_permission_rejected",
            message: proc.deniedPermission.readonly
              ? `ACP turn ended without a reply after read-only policy rejected tool "${proc.deniedPermission.tool}"`
              : `ACP turn ended without a reply after policy rejected tool "${proc.deniedPermission.tool}"`,
          }
        : null;
    const stopError =
      vendorError ??
      permissionAbortError ??
      (res.stopReason === "refusal" || res.stopReason === "max_turn_requests"
        ? {
            subtype: res.stopReason,
            message: `ACP turn stopped with reason: ${res.stopReason}`,
          }
        : null);
    const ok = !interrupted && stopError === null;
    const error = !ok && !interrupted ? (stopError ?? undefined) : undefined;

    finishAcpTurn(host, st, proc, batch, {
      ok,
      interrupted,
      interruptedTools,
      durationMs: Math.max(0, at - startedAt),
      usage: res.usage,
      error,
      at,
    });
  } catch (err) {
    await Promise.resolve();
    await Promise.resolve();
    if (proc.streamEnded || st.proc !== proc) return;

    const at = Date.now();
    const interruptedTools = collectInterruptedTools(proc, st.background.descriptions());
    flushTextBuffer(host, st, proc, at);
    closeOpenTools(host, st, proc, at);

    const isCancelledRpc =
      (err instanceof RequestError && err.code === -32800) ||
      st.turnInterrupted ||
      st.stopRequested ||
      st.steerInterruptPending;
    if (isCancelledRpc) {
      finishAcpTurn(host, st, proc, batch, {
        ok: false,
        interrupted: true,
        interruptedTools,
        durationMs: Math.max(0, at - startedAt),
        usage: null,
        at,
      });
      return;
    }

    const classified =
      host.config.errors?.classifyTurnError?.(err) ??
      classifyAcpTurnError(host.vendor, err, host.config.errors?.isSessionNotFoundError);
    finishAcpTurn(host, st, proc, batch, {
      ok: false,
      interrupted: false,
      interruptedTools,
      durationMs: Math.max(0, at - startedAt),
      usage: null,
      error: classified,
      at,
    });
  }
}

function finishAcpTurn(
  host: AcpDriverHost,
  st: AcpSessionState,
  proc: AcpProc,
  batch: AcpBatch,
  outcome: AcpTurnOutcome,
): void {
  proc.standaloneReply = null;
  proc.deniedPermission = null;
  const settled = st.inFlight.length > 0 ? [...st.inFlight] : [batch];
  st.inFlight = [];
  st.selfTurn = false;
  const wasUserStop = st.stopRequested;
  const isSteer =
    outcome.interrupted &&
    st.steerInterruptPending &&
    !wasUserStop &&
    proc.closing !== "shutdown" &&
    !host.isShuttingDown();
  st.turnInterrupted = false;
  st.stopRequested = false;
  st.steerInterruptPending = false;
  st.cancelSent = false;
  clearAcpBackgroundTasks(host, st, proc, outcome.at);
  const steerInterruptedTools = isSteer ? outcome.interruptedTools : [];
  if (isSteer) st.steerNotice = { tools: steerInterruptedTools };

  const event: Extract<DriverEvent, { type: "turn.ended" }> = {
    type: "turn.ended",
    ok: outcome.ok,
    interrupted: outcome.interrupted,
    messageIds: settled.flatMap((b) => b.messageIds),
    durationMs: outcome.durationMs,
    ...(proc.closing === "shutdown" && (!outcome.ok || outcome.interrupted)
      ? { shutdown: true as const }
      : {}),
    ...(isSteer ? { supersededBySteer: true as const } : {}),
    ...(steerInterruptedTools.length > 0 ? { interruptedTools: steerInterruptedTools } : {}),
    ...(outcome.error ? { error: outcome.error } : {}),
    at: outcome.at,
  };

  if (!outcome.ok && !outcome.interrupted) {
    host.forgetWritten(st, settled);
  } else {
    host.markHealthy(st.id);
  }

  host.cancelUsagePush(st);
  const row = host.row(st);
  const mergedUsage = mergeAcpPromptUsage(
    row?.usage ?? ZERO_USAGE,
    proc.baseUsage,
    outcome.usage,
    proc.latestContextUsed,
    host.config.usageMode ?? "turn",
  );
  const patch: AgentSessionPatch = {
    status: "idle",
    lastEventAt: outcome.at,
  };
  if (mergedUsage !== null) patch.usage = mergedUsage;
  if (outcome.error?.subtype === "session_poisoned") {
    st.resumeHint = false;
    st.hasConversation = false;
    patch.hasCompletedTurn = false;
  } else if (row?.hasCompletedTurn === false) {
    patch.hasCompletedTurn = true;
  }
  host.update(st, patch);

  host.clearTimer(st, "interruptTimer");
  if (!proc.closing) clearKillTimer(proc);
  host.emit(st.id, event);
  host.resolveInterrupt(st);
  host.afterTurn(st, proc, { afterUserStop: wasUserStop });
  host.settled(st);
}
