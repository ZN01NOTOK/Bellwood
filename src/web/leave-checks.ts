/** Why this window should not load again yet: the user finishes what is "sending" (its result is not known), "sign-in" and staged "files" first, and may give up "unsaved" text. */
export type LeaveReason = "sending" | "sign-in" | "files" | "unsaved";

const checks = new Set<{ readonly reason: LeaveReason; readonly check: () => boolean }>();

export function registerLeaveCheck(reason: LeaveReason, check: () => boolean): () => void {
  const entry = { reason, check };
  checks.add(entry);
  return () => checks.delete(entry);
}

export const holdsLeaving = (reason: LeaveReason): boolean => [...checks].some((entry) => entry.reason === reason && entry.check());
