import { useInsertionEffect, useRef } from "react";

/** Why this window should not load again yet: the user finishes what is "sending" (its result is not known), "sign-in", files still in "reading" and staged "files" first, and may give up "unsaved" text. */
export type LeaveReason = "sending" | "sign-in" | "reading" | "files" | "unsaved";

const checks = new Set<{ readonly reason: LeaveReason; readonly check: () => boolean }>();

export function registerLeaveCheck(reason: LeaveReason, check: () => boolean): () => void {
  const entry = { reason, check };
  checks.add(entry);
  return () => checks.delete(entry);
}

export const holdsLeaving = (reason: LeaveReason): boolean => [...checks].some((entry) => entry.reason === reason && entry.check());

/** Counts while the component is mounted, also while an Activity hides it: that keeps what was typed but ends every other kind of effect. */
export function useLeaveCheck(reason: LeaveReason, holds: boolean): void {
  const latest = useRef(holds);
  latest.current = holds;
  useInsertionEffect(() => registerLeaveCheck(reason, () => latest.current), [reason]);
}
