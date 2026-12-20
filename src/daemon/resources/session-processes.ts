// Invariant: automatic reaping only stops a session's descendants that run inside that session's own folders; anything else it started stays running until the user decides in Resources.
import type { SessionId } from "../../shared/domain.ts";
import {
  parseTerminalOwnerTag,
  reapTaggedProcesses,
  runsInsideRoots,
  scanTaggedProcesses,
  type ListTaggedProcessesOptions,
  type ReapTaggedProcessesOptions,
  type TaggedProcessInfo,
} from "../platform/index.ts";
import type { SessionTmpStore } from "../session-tmp.ts";
import type { Db } from "../store/index.ts";

export interface SessionProcess {
  readonly pid: number;
  readonly sessionId: SessionId | null;
  readonly tag: string;
  readonly command: string;
  readonly cwd: string | null;
  readonly sessionPrivate: boolean;
}

export interface SessionReapCheck {
  readonly complete: boolean;
}

export interface SessionProcessReaper {
  /**
   * Precondition: sessionId has ended or is ending and its agent process has exited.
   * Postcondition: stops the session's tagged descendants that run inside its working directory or a temp dir of this daemon; leaves the rest running.
   */
  reapSession(sessionId: SessionId, verify?: boolean): Promise<number[] | SessionReapCheck>;

  listEnded(activeSessionIds: ReadonlySet<number>, runningTriggerIds: ReadonlySet<number>): Promise<SessionProcess[] | null>;

  /**
   * Precondition: the user chose to stop pid.
   * Postcondition: stops pid (and the group it leads) only if it still carries tag; returns whether it exited.
   */
  reapOne(pid: number, tag: string): Promise<boolean>;
}

export interface SessionProcessReaperOptions {
  readonly activeTerminalTags?: () => ReadonlySet<number>;
  readonly db: Db;
  readonly tagNonce: string;
  readonly ownerTag: (sessionId: SessionId) => string;
  readonly sessionTmp: Pick<SessionTmpStore, "get" | "isSessionTmpPath">;
  readonly platform?: ListTaggedProcessesOptions & ReapTaggedProcessesOptions;
}

function parseIdFromTag(tag: string, pattern: RegExp): number | null {
  const match = pattern.exec(tag);
  if (match === null) return null;
  const id = Number(match[1]);
  return Number.isSafeInteger(id) ? id : null;
}

const parseSessionIdFromTag = (tag: string): SessionId | null => parseIdFromTag(tag, /^s([1-9]\d*):/);
const parseTriggerIdFromTag = (tag: string): number | null => parseIdFromTag(tag, /^trigger([1-9]\d*):/);

export function createSessionProcessReaper(options: SessionProcessReaperOptions): SessionProcessReaper {
  const { db, tagNonce, ownerTag, sessionTmp } = options;

  const sessionRoots = (sessionId: SessionId): string[] => {
    const cwd = db.get<{ cwd: string }>("SELECT cwd FROM agent_sessions WHERE id = ?", sessionId)?.cwd;
    const tmp = sessionTmp.get(sessionId);
    return [cwd, tmp].filter((p): p is string => typeof p === "string" && p !== "");
  };

  const isSessionPrivate = (proc: Pick<TaggedProcessInfo, "cwd">, roots: readonly string[]): boolean =>
    proc.cwd !== null && (sessionTmp.isSessionTmpPath(proc.cwd) || runsInsideRoots(proc, roots));

  return {
    async reapSession(sessionId, verify) {
      const roots = sessionRoots(sessionId);
      if (verify) {
        const tag = ownerTag(sessionId);
        if (!tagNonce || tag !== `s${sessionId}:${tagNonce}` || (options.platform?.platform ?? process.platform) !== "linux") return { complete: false };
        let uncertain = false;
        const result = await reapTaggedProcesses(tag, {
          ...options.platform, individualPids: true,
          select(proc) {
            if (proc.cwd === null) uncertain = true;
            return runsInsideRoots(proc, roots);
          },
          onUnreadableEnvironment(_pid, cwd) {
            if (runsInsideRoots({ cwd }, roots)) uncertain = true;
          },
        });
        return { complete: !uncertain && !result.scanFailed && !result.uncheckedCwd && result.survivingPids.length === 0 };
      }
      const result = await reapTaggedProcesses(ownerTag(sessionId), { ...options.platform, select: (proc) => isSessionPrivate(proc, roots) });
      return [...result.reapedPids];
    },

    async listEnded(activeSessionIds, runningTriggerIds) {
      const found = await scanTaggedProcesses(`:${tagNonce}`, options.platform);
      if (found === null) return null;
      const rootsBySession = new Map<SessionId, string[]>();
      const rootsOf = (sessionId: SessionId) => {
        let roots = rootsBySession.get(sessionId);
        if (roots === undefined) {
          roots = sessionRoots(sessionId);
          rootsBySession.set(sessionId, roots);
        }
        return roots;
      };
      return found.flatMap((proc): SessionProcess[] => {
        const sessionId = parseSessionIdFromTag(proc.tag);
        if (sessionId !== null && activeSessionIds.has(sessionId)) return [];
        const terminalId = parseTerminalOwnerTag(proc.tag)?.terminalId ?? null;
        if (terminalId !== null && options.activeTerminalTags?.().has(terminalId)) return [];
        const triggerId = parseTriggerIdFromTag(proc.tag);
        if (triggerId !== null && runningTriggerIds.has(triggerId)) return [];
        const sessionPrivate = terminalId === null && isSessionPrivate(proc, sessionId === null ? [] : rootsOf(sessionId));
        return [{ pid: proc.pid, sessionId, tag: proc.tag, command: proc.command, cwd: proc.cwd, sessionPrivate }];
      });
    },

    async reapOne(pid, tag) {
      if (tag === "") return false;
      const result = await reapTaggedProcesses(tag, { ...options.platform, select: (proc) => proc.pid === pid });
      return result.reapedPids.includes(pid);
    },
  };
}
