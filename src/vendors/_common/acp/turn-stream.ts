import { acpActivity, childSession } from "./activity.ts";
import { acpChecklistFromSessionUpdate, acpChecklistFromToolUpdate } from "./checklist.ts";
import { positiveContextTokens } from "../../../daemon/driver/usage.ts";
import type { SessionNotification, ToolCall, ToolCallUpdate } from "@agentclientprotocol/sdk/unstable";
import { pickStepInput, toolStepSignature } from "../../../daemon/driver/protocol.ts";
import { redactSecrets } from "../../../daemon/ledger/redact.ts";
import {
  ACP_BACKGROUND_TEXT_FLUSH_MS,
  BACKGROUND_TASK_ID_MAX_CHARS,
  BACKGROUND_TASK_LABEL_MAX_CHARS,
  MAX_MESSAGE_BYTES,
  SESSION_STEPS_KEEP,
  STEER_INTERRUPTED_TOOLS_MAX,
  STEER_INTERRUPTED_TOOL_DESC_MAX_CHARS,
  normalizeAgentText,
  sanitizeAgentText,
  truncateChars,
  vendorSpec,
  type ChecklistUpdate,
} from "../../../shared/index.ts";
import { toolResultOutputs } from "../tool-output.ts";
import { ZERO_USAGE, type AcpDriverHost, type AcpProc, type AcpSessionState } from "./driver-state.ts";
import {
  REPLAYED_HISTORY_SESSION_UPDATES,
  applyAcpUsageUpdate,
  defaultExtractAcpToolUse,
  parseAcpAvailableCommands,
} from "./protocol.ts";
import type { AcpTrackedToolCall } from "./types.ts";

export const ACP_TURN_SCOPED_SESSION_UPDATES: ReadonlySet<string> = new Set([
  "agent_message_chunk",
  "agent_thought_chunk",
  "tool_call",
  "tool_call_update",
  "plan",
  "compaction_update",
]);

/**
 * Precondition: input describes a session/update notification that has passed sessionId matching.
 * Postcondition: returns false for turn-scoped updates once initSeen is true and no turn is active (busy is false), and returns true for session-level metadata updates or updates during an active turn or unswallowed pre-init replay.
 */
export function shouldProcessTurnSessionUpdate(input: {
  readonly sessionUpdate: string;
  readonly busy: boolean;
  readonly initSeen: boolean;
  readonly swallowingReplay: boolean;
}): boolean {
  if (input.swallowingReplay && REPLAYED_HISTORY_SESSION_UPDATES.has(input.sessionUpdate)) return false;
  if (!ACP_TURN_SCOPED_SESSION_UPDATES.has(input.sessionUpdate)) return true;
  return !input.initSeen || input.busy;
}

function clearBgTextFlushTimer(proc: AcpProc): void {
  if (proc.bgTextFlushTimer !== null) {
    clearTimeout(proc.bgTextFlushTimer);
    proc.bgTextFlushTimer = null;
  }
}

export function resetTurnBuffers(st: AcpSessionState, proc: AcpProc): void {
  clearBgTextFlushTimer(proc);
  proc.turnSeq += 1;
  proc.textSegmentSeq = 0;
  proc.thinkingSeq = 0;
  proc.textBuffer = "";
  proc.textBufferBytes = 0;
  proc.textMessageId = null;
  proc.deniedPermission = null;
  proc.inThinkingRun = false;
  proc.activeTools.clear();
  st.turnInterrupted = false;
  st.stopRequested = false;
  st.steerInterruptPending = false;
  st.cancelSent = false;
}

function scopedUuid(proc: AcpProc, suffix: string): string {
  const sid = proc.acpSessionId ?? "acp";
  return `acp:${sid}:${proc.processScope}:t${proc.turnSeq}:${suffix}`;
}

export function emitAcpChecklist(host: AcpDriverHost, st: AcpSessionState, proc: AcpProc, update: ChecklistUpdate, at: number): void {
  flushTextBuffer(host, st, proc, at);
  host.emit(st, { type: "agent.checklist", uuid: scopedUuid(proc, `checklist:${++proc.checklistSeq}`), update, at });
}

export function flushTextBuffer(host: AcpDriverHost, st: AcpSessionState, proc: AcpProc, at: number): void {
  clearBgTextFlushTimer(proc);
  const text = proc.textBuffer;
  proc.textBuffer = "";
  proc.textBufferBytes = 0;
  proc.textMessageId = null;
  const clean = normalizeAgentText(text);
  if (clean === null) {
    if (proc.deniedPermission !== null) proc.deniedPermission.preDenyTextBufferLen = 0;
    return;
  }
  if (proc.deniedPermission !== null) {
    const postDeny = text.slice(proc.deniedPermission.preDenyTextBufferLen);
    if (normalizeAgentText(postDeny) !== null) {
      proc.deniedPermission = null;
    } else {
      proc.deniedPermission.preDenyTextBufferLen = 0;
    }
  }
  proc.textSegmentSeq += 1;
  host.emit(st, {
    type: "agent.text",
    uuid: scopedUuid(proc, `m${proc.textSegmentSeq}`),
    text: clean,
    at,
  });
}

function appendTextDelta(
  host: AcpDriverHost,
  st: AcpSessionState,
  proc: AcpProc,
  delta: string,
  messageId: string | null,
  at: number,
): void {
  const cleanDelta = sanitizeAgentText(delta);
  if (cleanDelta === "") return;
  proc.inThinkingRun = false;
  if (
    messageId !== null &&
    proc.textMessageId !== null &&
    messageId !== proc.textMessageId &&
    proc.textBuffer !== ""
  ) {
    flushTextBuffer(host, st, proc, at);
  }
  const bytes = Buffer.from(cleanDelta, "utf8");
  const reply = proc.standaloneReply;
  if (reply) {
    // Without a wire ID, only contiguous text chunks identify one reply.
    const key = messageId ?? proc.textSegmentSeq;
    if (
      (reply.messageKey !== null && reply.messageKey !== key) ||
      (messageId?.length ?? 0) > MAX_MESSAGE_BYTES ||
      reply.bytes + bytes.length > MAX_MESSAGE_BYTES
    ) {
      proc.standaloneReply = null;
    } else {
      reply.messageKey = key;
      reply.text += cleanDelta;
      reply.bytes += bytes.length;
    }
  }
  let offset = 0;
  while (offset < bytes.length) {
    let end = Math.min(bytes.length, offset + MAX_MESSAGE_BYTES - proc.textBufferBytes);
    while (end < bytes.length && end > offset && (bytes[end]! & 0xc0) === 0x80) end--;
    if (end === offset) {
      flushTextBuffer(host, st, proc, at);
      continue;
    }
    const isFirst = proc.textBuffer === "";
    const chunk = bytes.subarray(offset, end).toString("utf8");
    proc.textBuffer += chunk;
    proc.textBufferBytes += end - offset;
    if (messageId !== null) proc.textMessageId = messageId;
    offset = end;
    if (proc.textBufferBytes >= MAX_MESSAGE_BYTES) {
      flushTextBuffer(host, st, proc, at);
    } else {
      host.emit(st, { type: "agent.text_delta", delta: chunk, ...(isFirst ? { reset: true } : {}), at });
    }
  }
  if (st.background.active && proc.textBuffer !== "") {
    clearBgTextFlushTimer(proc);
    proc.bgTextFlushTimer = setTimeout(() => {
      proc.bgTextFlushTimer = null;
      if (st.proc !== proc || proc.streamEnded || !st.background.active || proc.textBuffer === "") return;
      flushTextBuffer(host, st, proc, Date.now());
    }, ACP_BACKGROUND_TEXT_FLUSH_MS);
    proc.bgTextFlushTimer.unref();
  }
}

function commandDescriptionOf(input: unknown): string | null {
  if (input === null || typeof input !== "object" || Array.isArray(input)) return null;
  const args = input as Record<string, unknown>;
  for (const key of ["CommandLine", "command", "cmd"] as const) {
    const value = args[key];
    if (typeof value === "string" && value.trim() !== "") return value;
  }
  return null;
}

export function collectInterruptedTools(
  proc: AcpProc,
  backgroundDescriptions: readonly string[],
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (raw: string): void => {
    if (out.length >= STEER_INTERRUPTED_TOOLS_MAX) return;
    const normalized = truncateChars(
      redactSecrets(raw).replace(/\s+/g, " ").trim(),
      STEER_INTERRUPTED_TOOL_DESC_MAX_CHARS,
    );
    if (normalized === "" || seen.has(normalized)) return;
    seen.add(normalized);
    out.push(normalized);
  };
  for (const tool of proc.activeTools.values()) {
    if (!tool.resultEmitted || tool.failedDuringSteerCancel) {
      push(commandDescriptionOf(tool.input) ?? tool.backgroundLabel ?? tool.name);
    }
  }
  for (const desc of backgroundDescriptions) push(desc);
  return out;
}

export function clearAcpBackgroundTasks(
  host: AcpDriverHost,
  st: AcpSessionState,
  proc: AcpProc,
  at: number,
): void {
  if (st.proc !== proc || !st.background.active) return;
  st.background.clear();
  host.emit(st, { type: "background.changed", count: 0, tasks: [], at });
}

function backgroundTaskIdOf(toolCallId: string): string {
  return truncateChars(toolCallId, BACKGROUND_TASK_ID_MAX_CHARS);
}

function backgroundLabelOf(tool: AcpTrackedToolCall): string {
  const args =
    tool.input !== null && typeof tool.input === "object" && !Array.isArray(tool.input)
      ? (tool.input as Record<string, unknown>)
      : null;
  const raw =
    commandDescriptionOf(tool.input) ??
    (typeof args?.toolSummary === "string" && args.toolSummary.trim() !== "" ? args.toolSummary : null) ??
    (typeof tool.title === "string" && tool.title.trim() !== "" ? tool.title : null) ??
    tool.name;
  return truncateChars(redactSecrets(raw).replace(/\s+/g, " ").trim(), BACKGROUND_TASK_LABEL_MAX_CHARS);
}

// Antigravity ACP keeps async run_command tool_calls in_progress while streaming the next model step.
function promoteOpenBackgroundCommands(
  host: AcpDriverHost,
  st: AcpSessionState,
  proc: AcpProc,
  at: number,
  predicate?: (tool: AcpTrackedToolCall) => boolean,
): void {
  const isBgTool = host.config.isBackgroundCommandTool;
  if (!isBgTool || proc.activeTools.size === 0 || !host.busy(st) || proc.swallowingReplay) return;
  const closedIds: string[] = [];
  const promoted: Array<{ id: string; label: string }> = [];
  for (const tool of proc.activeTools.values()) {
    if (tool.resultEmitted || tool.pending || !isBgTool(tool.name)) continue;
    if (predicate && !predicate(tool)) continue;
    const label = backgroundLabelOf(tool);
    tool.resultEmitted = true;
    tool.backgrounded = true;
    tool.backgroundLabel = label;
    const toolUseId = scopedUuid(proc, `tool:${tool.toolCallId}`);
    host.emit(st, { type: "agent.tool_update", toolUseId, background: true, taskId: backgroundTaskIdOf(tool.toolCallId), at });
    closedIds.push(toolUseId);
    promoted.push({ id: backgroundTaskIdOf(tool.toolCallId), label });
  }
  if (promoted.length === 0) return;
  host.emit(st, { type: "agent.tool_result", toolUseIds: closedIds, at });
  const promotedIds = new Set(promoted.map((t) => t.id));
  const next = [
    ...st.background
      .snapshot()
      .filter((t) => !promotedIds.has(t.id))
      .map((t) => ({ task_id: t.id, description: t.label, started_at: t.startedAt })),
    ...promoted.map((t) => ({ task_id: t.id, description: t.label, started_at: at })),
  ];
  host.onBackgroundTasksChanged(st, proc, next);
}

export function closeOpenTools(host: AcpDriverHost, st: AcpSessionState, proc: AcpProc, at: number): void {
  const unclosed: string[] = [];
  for (const tool of proc.activeTools.values()) {
    if (tool.backgrounded) {
      // Keep only the original turn's identity until the asynchronous receipt arrives.
      const pending = proc.backgroundReceipts ??= new Map<string, string>();
      pending.set(tool.toolCallId, scopedUuid(proc, `tool:${tool.toolCallId}`));
      if (pending.size > SESSION_STEPS_KEEP) pending.delete(pending.keys().next().value!);
    }
    if (!tool.resultEmitted) {
      tool.resultEmitted = true;
      unclosed.push(scopedUuid(proc, `tool:${tool.toolCallId}`));
    }
  }
  proc.activeTools.clear();
  if (unclosed.length > 0) {
    host.emit(st, { type: "agent.tool_result", toolUseIds: unclosed, at });
  }
}

function trackToolBounded(proc: AcpProc, entry: AcpTrackedToolCall): void {
  if (!proc.activeTools.has(entry.toolCallId) && proc.activeTools.size >= SESSION_STEPS_KEEP) {
    const oldestKey = proc.activeTools.keys().next().value;
    if (oldestKey !== undefined) proc.activeTools.delete(oldestKey);
  }
  proc.activeTools.set(entry.toolCallId, entry);
}

function handleToolUpdate(
  host: AcpDriverHost,
  st: AcpSessionState,
  proc: AcpProc,
  toolCall: ToolCall | ToolCallUpdate,
  at: number,
): void {
  flushTextBuffer(host, st, proc, at);
  proc.inThinkingRun = false;

  const toolCallId = toolCall.toolCallId;
  const toolUseId = scopedUuid(proc, `tool:${toolCallId}`);
  const existing = proc.activeTools.get(toolCallId);
  if (existing?.resultEmitted && !existing.backgrounded) return;
  const extractor = host.config.extractToolUse ?? defaultExtractAcpToolUse;
  const { name, input } = extractor(toolCall, existing);

  const checklist = acpChecklistFromToolUpdate(
    host.vendor,
    name,
    toolCall,
    input,
    host.config.checklist?.fromToolCall,
  );
  let nextChecklistJson = existing?.lastChecklistJson;
  if (checklist) {
    const checklistJson = JSON.stringify(checklist);
    if (checklistJson !== nextChecklistJson) {
      nextChecklistJson = checklistJson;
      emitAcpChecklist(host, st, proc, checklist, at);
    }
  }

  let tracked = existing;
  const terminal = toolCall.status === "completed" || toolCall.status === "failed" ? toolCall.status : undefined;
  // Older Kimi streams arguments as in_progress from the first event.
  const running = toolCall.status === "in_progress" && (host.vendor !== "kimi" ||
    (existing?.awaitingArgs === true && toolCall.rawInput != null && typeof toolCall.rawInput === "object" && !Array.isArray(toolCall.rawInput)));
  const rawTitle = typeof toolCall.title === "string" && toolCall.title.trim() !== "" ? toolCall.title.trim() : null;
  if (!tracked) {
    tracked = {
      toolCallId,
      name,
      input,
      title: rawTitle,
      kind: toolCall.kind ?? null,
      usageAtStart: proc.lastUsageUsed,
      resultEmitted: false,
      pending: !running,
      awaitingArgs: toolCall.status === "pending",
      ...(nextChecklistJson !== undefined ? { lastChecklistJson: nextChecklistJson } : {}),
    };
    trackToolBounded(proc, tracked);
    const { fact, phase } = acpActivity(host.vendor, toolCall, tracked);
    host.emit(st, {
      type: "agent.tool",
      fact,
      ...(host.vendor === "opencode" && { childSession: childSession(toolCall, proc.acpSessionId), delegates: name === "subagent" || name === "task" }),
      uuid: toolUseId,
      toolUseId,
      name,
      input,
      ...(tracked.pending ? { pending: true } : {}),
      at,
    });
    if (!terminal && phase) host.emit(st, { type: "agent.tool_update", toolUseId, phase, proposed: tracked.pending, at });
  } else {
    const prevSig = toolStepSignature(tracked.name, tracked.input);
    tracked.name = name;
    tracked.input = input;
    if (rawTitle !== null) tracked.title = rawTitle;
    if (nextChecklistJson !== undefined) tracked.lastChecklistJson = nextChecklistJson;
    if (toolCall.kind !== undefined) tracked.kind = toolCall.kind;
    const { fact, changed, phase } = acpActivity(host.vendor, toolCall, tracked);
    if (!terminal && (changed || phase)) {
      host.emit(st, { type: "agent.tool_update", toolUseId, ...(changed && { fact }), ...(phase && { phase }), proposed: tracked.pending && !running, at });
    }
    if (!tracked.resultEmitted && !terminal && toolStepSignature(name, input) !== prevSig) {
      host.emit(st, {
        type: "agent.tool_preview",
        toolUseId,
        name,
        input: pickStepInput(input),
        at,
      });
    }
  }

  if (tracked.pending && !tracked.resultEmitted && running) {
    tracked.pending = false;
    host.emit(st, { type: "agent.tool_running", toolUseId, at });
  }

  if (tracked.backgrounded && terminal) {
    host.emit(st, { type: "agent.tool_update", toolUseId, outcome: terminal, at });
    tracked.backgrounded = false;
    if (toolCall.status === "failed" && st.steerInterruptPending && !st.stopRequested) {
      tracked.failedDuringSteerCancel = true;
    }
    const targetId = backgroundTaskIdOf(toolCallId);
    const current = st.background.snapshot();
    const remaining = current.filter((t) => t.id !== targetId);
    if (remaining.length !== current.length) {
      host.onBackgroundTasksChanged(
        st,
        proc,
        remaining.map((t) => ({ task_id: t.id, description: t.label, started_at: t.startedAt })),
      );
    }
    return;
  }

  if (!tracked.resultEmitted && terminal) {
    tracked.resultEmitted = true;
    if (toolCall.status === "failed" && st.steerInterruptPending && !st.stopRequested) {
      tracked.failedDuringSteerCancel = true;
    }
    const signals = vendorSpec(host.vendor).skillSignals;
    const emptyCompletedReadByPath =
      toolCall.status === "completed" &&
      toolCall.content === undefined &&
      toolCall.rawOutput === undefined &&
      signals.readByPath !== undefined &&
      Object.hasOwn(signals.readByPath, tracked.name);
    const resultPayload = emptyCompletedReadByPath
      ? { ...toolCall, [signals.outputField]: "completed" }
      : toolCall;
    host.emit(st, {
      type: "agent.tool_result",
      toolUseIds: [toolUseId],
      outcomes: { [toolUseId]: terminal },
      fact: tracked.fact,
      ...toolResultOutputs(host.vendor, [[toolUseId, resultPayload]]),
      at,
    });
  }
}

export function handleSessionUpdate(
  host: AcpDriverHost,
  st: AcpSessionState,
  proc: AcpProc,
  notification: SessionNotification,
  at: number,
): void {
  if (st.proc !== proc || proc.streamEnded) return;
  const { update } = notification;
  if (notification.sessionId !== proc.acpSessionId && proc.initSeen) return;
  if (update.sessionUpdate === "tool_call_update" && host.vendor === "agy" && !proc.swallowingReplay && !proc.activeTools.has(update.toolCallId)) {
    const toolUseId = proc.backgroundReceipts?.get(update.toolCallId);
    if (update.status === "completed" || update.status === "failed") {
      if (toolUseId) {
        proc.backgroundReceipts?.delete(update.toolCallId);
        host.emit(st, { type: "agent.tool_update", toolUseId, outcome: update.status, at });
      }
      return;
    }
    if (toolUseId) return;
  }

  if (
    !shouldProcessTurnSessionUpdate({
      sessionUpdate: update.sessionUpdate,
      busy: host.busy(st),
      initSeen: proc.initSeen,
      swallowingReplay: proc.swallowingReplay,
    })
  ) {
    return;
  }

  const batch = st.inFlight[0];
  if (proc.initSeen && batch) host.markProcessing(st, batch, at);

  switch (update.sessionUpdate) {
    case "available_commands_update": {
      const commands = parseAcpAvailableCommands(update.availableCommands);
      st.cachedCommands = commands;
      host.emit(st, { type: "commands.changed", commands, at });
      return;
    }
    case "config_option_update": {
      proc.configOptions = [...update.configOptions];
      return;
    }
    case "current_mode_update": {
      if (proc.modes) {
        proc.modes = { ...proc.modes, currentModeId: update.currentModeId };
      }
      return;
    }
    case "usage_update": {
      const used =
        typeof update.used === "number" && Number.isFinite(update.used) && update.used >= 0
          ? update.used
          : null;
      if (used !== null) {
        promoteOpenBackgroundCommands(
          host,
          st,
          proc,
          at,
          (tool) => tool.usageAtStart !== null && used > tool.usageAtStart,
        );
        proc.lastUsageUsed = used;
      }
      if (proc.inThinkingRun && st.background.active) {
        proc.inThinkingRun = false;
        host.emit(st, { type: "agent.thinking_done", at });
      }
      const measured = positiveContextTokens(update.used);
      if (measured !== null) {
        proc.latestContextUsed = measured;
        const current = host.row(st)?.usage ?? ZERO_USAGE;
        const next = applyAcpUsageUpdate(current, update);
        if (next !== null) host.pushUsage(st, next);
      }
      return;
    }
    case "agent_thought_chunk": {
      if (update.content.type === "text" && update.content.text === "") return;
      promoteOpenBackgroundCommands(host, st, proc, at);
      flushTextBuffer(host, st, proc, at);
      if (!proc.inThinkingRun) {
        proc.inThinkingRun = true;
        proc.thinkingSeq += 1;
        host.emit(st, {
          type: "agent.thinking",
          uuid: scopedUuid(proc, `th${proc.thinkingSeq}`),
          at,
        });
      }
      return;
    }
    case "agent_message_chunk": {
      if (update.content.type === "text") {
        if (sanitizeAgentText(update.content.text) !== "") {
          promoteOpenBackgroundCommands(host, st, proc, at);
        }
        appendTextDelta(host, st, proc, update.content.text, update.messageId ?? null, at);
      } else {
        promoteOpenBackgroundCommands(host, st, proc, at);
        proc.standaloneReply = null;
      }
      return;
    }
    case "plan": {
      const checklist = acpChecklistFromSessionUpdate(host.vendor, update);
      if (checklist) emitAcpChecklist(host, st, proc, checklist, at);
      return;
    }
    case "tool_call":
    case "tool_call_update": {
      if (update.sessionUpdate === "tool_call") proc.backgroundReceipts?.delete(update.toolCallId);
      handleToolUpdate(host, st, proc, update, at);
      return;
    }
    case "compaction_update": {
      if ("status" in update && update.status === "completed") {
        host.reinjectAfterCompaction(st, proc);
        flushTextBuffer(host, st, proc, at);
        host.emit(st, {
          type: "context.compacted",
          uuid: scopedUuid(proc, `compact:${at}`),
          trigger: null,
          preTokens: null,
          postTokens: null,
          at,
        });
      }
      return;
    }
    default:
      return;
  }
}
