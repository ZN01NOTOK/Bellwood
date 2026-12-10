// Single write boundary for BaseProc lifecycle fields (initSeen, closing, killTimer) and derived ProcPhase transitions.
import type { SessionExitReason } from "../../shared/driver.ts";

export type SoftCloseReason = "idle" | "auth_refresh";
export type HardCloseReason = "interrupt" | "shutdown";
export type ClosingReason = SoftCloseReason | HardCloseReason;

export type ProcPhase =
  | { readonly kind: "starting" }
  | { readonly kind: "ready" }
  | { readonly kind: "soft-closing"; readonly reason: SoftCloseReason }
  | { readonly kind: "hard-closing"; readonly reason: HardCloseReason }
  | { readonly kind: "exited" };

export interface ProcLifecycleFields {
  readonly initSeen: boolean;
  readonly closing: ClosingReason | null;
  readonly killTimer: NodeJS.Timeout | null;
}

interface MutableProcLifecycleFields {
  initSeen: boolean;
  closing: ClosingReason | null;
  killTimer: NodeJS.Timeout | null;
}

export type ProcLifecycleEvent =
  | { readonly type: "handshake_ok" }
  | { readonly type: "soft_close"; readonly reason: SoftCloseReason }
  | { readonly type: "hard_close"; readonly reason: HardCloseReason; readonly busy: boolean; readonly shutdownPath?: boolean }
  | { readonly type: "exit" };

export interface ProcTransitionPlan {
  readonly accepted: boolean;
  readonly setInitSeen?: true;
  readonly setClosing?: ClosingReason;
  readonly clearKillTimer: boolean;
  readonly markExited?: true;
  readonly effect: "none" | "soft_close" | "shutdown_end_stdin" | "sigint" | "sigint_with_kill_timer";
}

export interface ProcTransitionHooks {
  readonly endStdin?: (reason: SoftCloseReason | "shutdown") => void;
  readonly sendSigint?: () => void;
  readonly forceKill?: () => void;
  readonly shouldDeferSoftClose?: () => boolean;
  readonly onSoftCloseCapExceeded?: () => void;
  readonly interruptGraceMs?: number;
  readonly softCloseTurnMaxMs?: number;
  readonly now?: () => number;
}

export interface HandshakeGuardInput {
  readonly attached: boolean;
  readonly stopRequested: boolean;
  readonly shuttingDown: boolean;
  readonly ended: boolean;
}

export type HandshakeGuardDecision =
  | { readonly kind: "proceed" }
  | { readonly kind: "ignore" }
  | { readonly kind: "abort"; readonly reason: ClosingReason; readonly action: "none" | "interrupt" | "shutdown" | "soft_idle" };

// Exited procs are tracked out-of-band so BaseProc keeps its plain-object shape for ...baseProc spreads and onProcessClose still reads initSeen/closing.
const exitedProcs = new WeakSet<ProcLifecycleFields>();

export function isSoftClose(closing: ClosingReason | null): closing is SoftCloseReason {
  return closing === "idle" || closing === "auth_refresh";
}

export function runsTurnWhileClosing(closing: ClosingReason | null, busy: boolean): boolean {
  return isSoftClose(closing) && busy;
}

export function closingExitReason(closing: ClosingReason | null, fallback: SessionExitReason = "crash"): SessionExitReason {
  if (closing === null) return fallback;
  return closing === "auth_refresh" ? "idle" : closing;
}

export function procPhase(proc: ProcLifecycleFields): ProcPhase {
  if (exitedProcs.has(proc)) return { kind: "exited" };
  if (proc.closing !== null) {
    return isSoftClose(proc.closing)
      ? { kind: "soft-closing", reason: proc.closing }
      : { kind: "hard-closing", reason: proc.closing };
  }
  return proc.initSeen ? { kind: "ready" } : { kind: "starting" };
}

export function clearKillTimer(proc: Pick<ProcLifecycleFields, "killTimer">): void {
  const mutable = proc as { killTimer: NodeJS.Timeout | null };
  if (mutable.killTimer) clearTimeout(mutable.killTimer);
  mutable.killTimer = null;
}

export function decideHandshakeCompletion(phase: ProcPhase, guard: HandshakeGuardInput): HandshakeGuardDecision {
  if (!guard.attached || phase.kind === "ready" || phase.kind === "exited") return { kind: "ignore" };
  if (phase.kind === "soft-closing" || phase.kind === "hard-closing") {
    return { kind: "abort", reason: phase.reason, action: "none" };
  }
  if (guard.stopRequested) return { kind: "abort", reason: "interrupt", action: "interrupt" };
  if (guard.shuttingDown) return { kind: "abort", reason: "shutdown", action: "shutdown" };
  if (guard.ended) return { kind: "abort", reason: "idle", action: "soft_idle" };
  return { kind: "proceed" };
}

export function runHandshakeTransition(
  proc: ProcLifecycleFields,
  guard: HandshakeGuardInput,
  onAbort: (reason: ClosingReason, action: "none" | "interrupt" | "shutdown" | "soft_idle") => void,
): boolean {
  const decision = decideHandshakeCompletion(procPhase(proc), guard);
  if (decision.kind === "ignore") return false;
  if (decision.kind === "abort") {
    onAbort(decision.reason, decision.action);
    return false;
  }
  return applyProcTransition(proc, { type: "handshake_ok" });
}

export function planProcTransition(phase: ProcPhase, event: ProcLifecycleEvent): ProcTransitionPlan {
  if (phase.kind === "exited") return { accepted: false, clearKillTimer: false, effect: "none" };
  switch (event.type) {
    case "handshake_ok":
      return phase.kind === "starting"
        ? { accepted: true, setInitSeen: true, clearKillTimer: false, effect: "none" }
        : { accepted: false, clearKillTimer: false, effect: "none" };
    case "soft_close":
      return phase.kind === "starting" || phase.kind === "ready"
        ? { accepted: true, setClosing: event.reason, clearKillTimer: true, effect: "soft_close" }
        : { accepted: false, clearKillTimer: false, effect: "none" };
    case "hard_close":
      if (phase.kind === "hard-closing") {
        // Shutdown still strips any per-process killTimer so only the global shutdown grace kills the child.
        return { accepted: false, clearKillTimer: Boolean(event.shutdownPath), effect: "none" };
      }
      if (phase.kind === "ready" && event.reason === "shutdown" && !event.busy) {
        return { accepted: true, setClosing: "shutdown", clearKillTimer: true, effect: "shutdown_end_stdin" };
      }
      return {
        accepted: true,
        setClosing: event.reason,
        clearKillTimer: true,
        effect: event.reason === "interrupt" && !event.shutdownPath ? "sigint_with_kill_timer" : "sigint",
      };
    case "exit":
      return { accepted: true, clearKillTimer: true, markExited: true, effect: "none" };
  }
}

function armForceKill(proc: ProcLifecycleFields, graceMs: number, forceKill: () => void): void {
  const mutable = proc as MutableProcLifecycleFields;
  if (mutable.killTimer) clearTimeout(mutable.killTimer);
  mutable.killTimer = setTimeout(() => {
    mutable.killTimer = null;
    forceKill();
  }, graceMs);
}

// deferUntil is locked once on entering soft-close and required on every re-arm so self-turns cannot extend the cap.
function armSoftCloseEscalation(
  proc: ProcLifecycleFields,
  deferUntil: number,
  hooks: Required<Pick<ProcTransitionHooks, "sendSigint" | "forceKill" | "shouldDeferSoftClose" | "onSoftCloseCapExceeded" | "interruptGraceMs" | "now">>,
): void {
  const mutable = proc as MutableProcLifecycleFields;
  if (mutable.killTimer) clearTimeout(mutable.killTimer);
  mutable.killTimer = setTimeout(() => {
    mutable.killTimer = null;
    if (procPhase(proc).kind !== "soft-closing") return;
    if (hooks.shouldDeferSoftClose()) {
      if (hooks.now() < deferUntil) return armSoftCloseEscalation(proc, deferUntil, hooks);
      hooks.onSoftCloseCapExceeded();
      return;
    }
    hooks.sendSigint();
    if (procPhase(proc).kind === "soft-closing") armForceKill(proc, hooks.interruptGraceMs, hooks.forceKill);
  }, hooks.interruptGraceMs);
}

export function applyProcTransition(proc: ProcLifecycleFields, event: ProcLifecycleEvent, hooks: ProcTransitionHooks = {}): boolean {
  const plan = planProcTransition(procPhase(proc), event);
  const mutable = proc as MutableProcLifecycleFields;
  if (plan.clearKillTimer) clearKillTimer(proc);
  if (!plan.accepted) return false;
  if (plan.setInitSeen) mutable.initSeen = true;
  if (plan.setClosing !== undefined) mutable.closing = plan.setClosing;
  if (plan.markExited) exitedProcs.add(proc);
  if (plan.effect === "soft_close") {
    hooks.endStdin?.(plan.setClosing as SoftCloseReason);
    if (procPhase(proc).kind === "soft-closing" && hooks.interruptGraceMs !== undefined && hooks.softCloseTurnMaxMs !== undefined) {
      const now = hooks.now ?? Date.now;
      armSoftCloseEscalation(proc, now() + hooks.softCloseTurnMaxMs, {
        sendSigint: hooks.sendSigint ?? (() => {}),
        forceKill: hooks.forceKill ?? (() => {}),
        shouldDeferSoftClose: hooks.shouldDeferSoftClose ?? (() => false),
        onSoftCloseCapExceeded: hooks.onSoftCloseCapExceeded ?? (() => {}),
        interruptGraceMs: hooks.interruptGraceMs,
        now,
      });
    }
  } else if (plan.effect === "shutdown_end_stdin") {
    hooks.endStdin?.("shutdown");
  } else if (plan.effect === "sigint" || plan.effect === "sigint_with_kill_timer") {
    hooks.sendSigint?.();
    if (plan.effect === "sigint_with_kill_timer" && procPhase(proc).kind === "hard-closing" && hooks.interruptGraceMs !== undefined && hooks.forceKill) {
      armForceKill(proc, hooks.interruptGraceMs, hooks.forceKill);
    }
  }
  return true;
}
