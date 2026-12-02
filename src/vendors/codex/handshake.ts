import { isSessionPoisonedMessage } from "../../daemon/driver/base-driver.ts";
import { CODEX_RESUME_REBAKES, personaSeenAtStart } from "../../daemon/driver/persona-note.ts";
import { vendorFailureOf, type AgentSessionPatch } from "../../shared/index.ts";
import { asObject, type CodexDriverHost, type Proc, type SessionState } from "./driver-state.ts";
import {
  ZERO_CODEX_USAGE_COUNTS,
  applyConfigRead,
  buildConfigReadRequest,
  buildInitializedNotification,
  buildSkillsExtraRootsRequest,
  buildThreadResumeRequest,
  buildThreadStartRequest,
} from "./protocol.ts";

const HANDSHAKE_PHASES = ["initialize", "skills_extra_roots", "config_read", "thread_resume", "thread_start"] as const;

export type HandshakePhase = (typeof HANDSHAKE_PHASES)[number];

export function isHandshakePhase(phase: string): phase is HandshakePhase {
  return (HANDSHAKE_PHASES as readonly string[]).includes(phase);
}

const CODEX_RECOVERABLE_RESUME_RE =
  /\bno\s+rollout\s+found\b|\b(?:no\s+such|unknown|missing|corrupt(?:ed)?|malformed|unreadable)\s+(?:thread|rollout|session|conversation)\b|\b(?:thread|rollout|session|conversation)(?:\s+(?:id|file))?(?:\s+\S+)?\s+(?:not\s+found|does\s+not\s+exist|is\s+missing|is\s+corrupt(?:ed)?|is\s+malformed|is\s+unreadable|corrupt(?:ed)?|malformed)\b|\b(?:invalid\s+(?:thread\s+id|rollout)|file\s+is\s+not\s+a\s+database|database\s+disk\s+image\s+is\s+malformed)\b/i;

function isCodexResumeFallbackEligible(errorObj: Record<string, unknown>, detail: string): boolean {
  if (errorObj.code === -32000 || errorObj.code === -32800) return false;
  const failureKind = vendorFailureOf(detail, "codex")?.kind;
  if (failureKind === "auth" || failureKind === "account_blocked" || failureKind === "quota") return false;
  if (errorObj.code === -32002 || isSessionPoisonedMessage(detail)) return true;
  return CODEX_RECOVERABLE_RESUME_RE.test(detail);
}

function codexErrorDetail(errorObj: Record<string, unknown>, fallback: string): string {
  const data = asObject(errorObj.data);
  let detail = typeof errorObj.message === "string" ? errorObj.message.trim() : "";
  for (const field of [errorObj.data, data?.message, data?.details, data?.error]) {
    if (typeof field !== "string") continue;
    const text = field.trim();
    if (text && !detail.includes(text)) detail = detail ? `${detail}: ${text}` : text;
  }
  if (errorObj.code === -32000 && !/auth/i.test(detail)) {
    return detail ? `auth_required: ${detail}` : "auth_required";
  }
  return detail || fallback;
}

function failStartup(host: CodexDriverHost, st: SessionState, proc: Proc, errorObj: Record<string, unknown>, fallback: string): void {
  proc.resolveReady({
    kind: "failed",
    exitCode: null,
    signal: null,
    stderr: proc.stderr,
    timedOut: false,
    errorMessage: codexErrorDetail(errorObj, fallback),
  });
  host.forceKillProc(st, proc);
}

function openThread(host: CodexDriverHost, st: SessionState, proc: Proc): void {
  const row = host.row(st);
  if (proc.launchConfig.pluginMcp !== null && proc.launchConfig.configuredMcp === null) {
    const readId = host.nextRequestSeq();
    proc.pendingRpcs.set(readId, "config_read");
    proc.child.stdin.write(buildConfigReadRequest(readId, row?.cwd ?? proc.launched.cwd) + "\n");
    return;
  }
  const sessionInfo = {
    vendorSessionId: row?.vendorSessionId ?? proc.threadId ?? "",
    cwd: row?.cwd ?? proc.launched.cwd,
    model: row?.model ?? proc.launched.model ?? proc.defaultModel,
  };
  const nextId = host.nextRequestSeq();
  if (proc.resume) {
    proc.pendingRpcs.set(nextId, "thread_resume");
    proc.child.stdin.write(buildThreadResumeRequest(nextId, sessionInfo, proc.launchConfig) + "\n");
  } else {
    proc.pendingRpcs.set(nextId, "thread_start");
    proc.child.stdin.write(buildThreadStartRequest(nextId, sessionInfo, proc.launchConfig) + "\n");
  }
}

function threadOpened(
  host: CodexDriverHost,
  st: SessionState,
  proc: Proc,
  resultObj: Record<string, unknown> | null,
  resumed: boolean,
  at: number,
): void {
  const thread = asObject(resultObj?.thread);
  const threadId = typeof thread?.id === "string" && thread.id !== "" ? thread.id : proc.threadId;
  const model =
    typeof thread?.model === "string" && thread.model !== ""
      ? thread.model
      : (host.row(st)?.model ?? proc.launched.model);
  completeThreadHandshake(host, st, proc, threadId, model, resumed, at);
}

export function onHandshakeResponse(
  host: CodexDriverHost,
  st: SessionState,
  proc: Proc,
  phase: HandshakePhase,
  errorObj: Record<string, unknown> | null,
  resultObj: Record<string, unknown> | null,
  at: number,
): void {
  switch (phase) {
    case "initialize": {
      if (errorObj) {
        failStartup(host, st, proc, errorObj, "initialize failed");
        return;
      }
      proc.child.stdin.write(buildInitializedNotification() + "\n");
      if (proc.launchConfig.skillRoots.length > 0) {
        const skillsId = host.nextRequestSeq();
        proc.pendingRpcs.set(skillsId, "skills_extra_roots");
        proc.child.stdin.write(buildSkillsExtraRootsRequest(skillsId, proc.launchConfig.skillRoots) + "\n");
        return;
      }
      openThread(host, st, proc);
      return;
    }

    case "skills_extra_roots": {
      // Older codex lacks skills/extraRoots/set; start without it.
      if (errorObj) {
        const message = typeof errorObj.message === "string" ? errorObj.message : JSON.stringify(errorObj);
        host.log(`[codex] session ${st.id} skills/extraRoots/set 失败，任务图手册只能按路径读：${message}`);
      }
      openThread(host, st, proc);
      return;
    }

    case "config_read": {
      // The reply holds the merged user configuration, so it is never logged.
      const launchConfig = errorObj ? null : applyConfigRead(proc.launchConfig, resultObj);
      if (launchConfig === null) {
        failStartup(host, st, proc, errorObj ?? {}, "config/read returned no MCP server table");
        return;
      }
      proc.launchConfig = launchConfig;
      openThread(host, st, proc);
      return;
    }

    case "thread_resume": {
      if (errorObj) {
        const detail = codexErrorDetail(errorObj, "thread/resume failed");
        if (!isCodexResumeFallbackEligible(errorObj, detail)) {
          failStartup(host, st, proc, errorObj, "thread/resume failed");
          return;
        }
        // Only fall back to thread/start when the saved rollout/thread is confirmed missing, corrupt, or poisoned.
        proc.resume = false;
        proc.threadId = null;
        const row = host.row(st);
        const sessionInfo = {
          cwd: row?.cwd ?? proc.launched.cwd,
          model: row?.model ?? proc.launched.model ?? proc.defaultModel,
        };
        const startId = host.nextRequestSeq();
        proc.pendingRpcs.set(startId, "thread_start");
        proc.child.stdin.write(buildThreadStartRequest(startId, sessionInfo, proc.launchConfig) + "\n");
        return;
      }
      threadOpened(host, st, proc, resultObj, true, at);
      return;
    }

    case "thread_start": {
      if (errorObj) {
        failStartup(host, st, proc, errorObj, "thread/start failed");
        return;
      }
      threadOpened(host, st, proc, resultObj, false, at);
      return;
    }
  }
}

function completeThreadHandshake(
  host: CodexDriverHost,
  st: SessionState,
  proc: Proc,
  threadId: string | null,
  model: string | null,
  resumed: boolean,
  at: number,
): void {
  if (threadId) proc.threadId = threadId;
  if (proc.initSeen) return;
  proc.initSeen = true;
  proc.resume = resumed;
  if (!resumed) {
    st.usageThreadId = proc.threadId;
    st.lastThreadTotal = { ...ZERO_CODEX_USAGE_COUNTS };
  } else if (st.usageThreadId !== proc.threadId) {
    st.usageThreadId = proc.threadId;
    st.lastThreadTotal = null;
  }
  host.markHealthy(st.id);
  host.setPersonaSeen(st, personaSeenAtStart(st, host.row(st), proc.personaLaunched, !resumed || CODEX_RESUME_REBAKES));
  host.clearTimer(st, "startTimer");

  const patch: AgentSessionPatch = {
    status: "running",
    lastEventAt: at,
    ...(proc.threadId ? { vendorSessionId: proc.threadId } : {}),
  };
  const row = host.row(st);
  if (row && row.hasCompletedTurn !== resumed) patch.hasCompletedTurn = resumed;
  st.resumeHint = null;
  host.update(st, patch);
  host.emit(st.id, {
    type: "session.started",
    resumed,
    model,
    tools: [],
    at,
  });
  proc.resolveReady({ kind: "ok" });
}
