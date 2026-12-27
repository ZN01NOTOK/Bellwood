import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createStore, useStore } from "zustand";
import type { PmId, ProjectFolder, TerminalId, TerminalSessionSummary, TerminalTarget } from "../shared/index.ts";
import { useClient } from "./device-scope.tsx";
import { newClientId } from "./format.ts";
import { useHubQueryClient } from "./query-client.ts";
import { TerminalInputBuffer } from "./terminal-input.ts";
import {
  INITIAL_TERMINAL_PANE_STATE, invalidateProjectTerminal, isTerminalToggleShortcut, reduceTerminalState, resolveNextTerminalTarget, terminalOpenErrorMessage,
  type TerminalUiEvent,
} from "./terminal-model.ts";

interface ProjectTerminalOptions {
  readonly pmId: PmId;
  readonly folders: readonly ProjectFolder[];
  /** Runs before each request, while the screen of the last one is still up. */
  readonly onRequest?: (requestSeq: number) => void | ((terminal: TerminalSessionSummary) => void);
  /** Hears that a shell was ended to make room for the next one. */
  readonly onReplaced?: (id: TerminalId) => void;
}

/** The shell of one project: what is asked of its computer, what is typed meanwhile, and what became of it. */
export function useProjectTerminal({ pmId, folders, onRequest, onReplaced }: ProjectTerminalOptions) {
  const client = useClient();
  const qc = useHubQueryClient();
  const [store] = useState(() => createStore(() => INITIAL_TERMINAL_PANE_STATE));
  const state = useStore(store);
  const dispatch = useCallback((event: TerminalUiEvent) => store.setState(reduceTerminalState(store.getState(), event), true), [store]);
  const seq = useRef(0);
  const buffer = useRef<TerminalInputBuffer | null>(null);
  const [pendingFolder, setPendingFolder] = useState<number | null>(null);
  const [goneSeq, setGoneSeq] = useState(0);
  const detach = useCallback(() => {
    seq.current++;
    buffer.current?.close();
  }, []);
  useLayoutEffect(() => detach, [detach]);

  const refresh = () => void invalidateProjectTerminal(qc, client.device, pmId);
  const begin = (target: TerminalTarget, design?: true) => {
    setPendingFolder(null);
    const requestSeq = ++seq.current;
    buffer.current?.close();
    buffer.current = new TerminalInputBuffer((message) => dispatch({ type: "open_failed", requestSeq, message }));
    const remember = onRequest?.(requestSeq);
    dispatch({ type: "open_requested", pmId, target, requestSeq, design });
    return { requestSeq, remember };
  };
  const attach = (terminal: TerminalSessionSummary, { requestSeq, remember }: ReturnType<typeof begin>) => {
    if (terminal.pmId !== pmId) throw new Error("Unexpected terminal project");
    if (remember) remember(terminal);
    if (seq.current !== requestSeq) return;
    // What was typed meanwhile may have failed this request already.
    if (store.getState().phase !== "error") dispatch({ type: "attaching", terminal, requestSeq });
    refresh();
  };
  const fail = (err: unknown, target: TerminalTarget, requestSeq: number) => {
    if (seq.current !== requestSeq) return;
    buffer.current?.close();
    const code = err && typeof err === "object" && "code" in err ? err.code : null;
    dispatch({ type: "open_failed", requestSeq, message: terminalOpenErrorMessage(code, target) });
  };

  const [ending, setEnding] = useState(false);
  const end = async (keepOutput = false) => {
    const id = state.terminalId;
    if (!id || ending) return;
    const requestSeq = seq.current;
    setPendingFolder(null);
    setEnding(true);
    try {
      await client.endTerminal(id);
      onReplaced?.(id);
      refresh();
      if (seq.current !== requestSeq) return;
      buffer.current?.close();
      if (keepOutput) dispatch({ type: "exited", terminalId: id, reason: "user_ended", signal: null, exitCode: null });
      else dispatch({ type: "ended", terminalId: id });
    } catch {
      if (seq.current !== requestSeq) return;
      if (keepOutput) buffer.current?.close();
      dispatch({ type: "disconnected", terminalId: id, message: "Could not end terminal" });
    } finally {
      setEnding(false);
    }
  };

  const openDesign = async (folderId: number) => {
    const target = { kind: "folder", folderId } as const;
    const request = begin(target, true);
    try {
      const { terminal } = await client.openTerminal(pmId, target, newClientId(), true);
      if (!terminal.design || terminal.folderId !== folderId) throw new Error("Unexpected Design terminal");
      attach(terminal, request);
    } catch (err) {
      fail(err, target, request.requestSeq);
    }
  };

  const open = async (target: TerminalTarget, previousId?: TerminalId, restart = false) => {
    const request = begin(target);
    const { requestSeq } = request;
    try {
      if (restart && previousId) {
        await client.endTerminal(previousId).catch((err) => { if (err?.status !== 404) throw err; });
        onReplaced?.(previousId);
      }
      if (seq.current !== requestSeq) return;
      const previous = !restart && previousId ? (await client.listTerminals(pmId)).terminals.find((t) => t.id === previousId) : null;
      if (seq.current !== requestSeq) return;
      attach(previous ?? (await client.openTerminal(pmId, target, newClientId())).terminal, request);
    } catch (err) {
      fail(err, target, requestSeq);
    }
  };

  /** Looks before it starts anything. A shell that this window remembers and its computer no longer has is reported as gone, not replaced. */
  const resume = async (target: TerminalTarget, lastId: TerminalId | null) => {
    const request = begin(target);
    const { requestSeq } = request;
    try {
      const { terminals } = await client.listTerminals(pmId);
      if (seq.current !== requestSeq || store.getState().phase === "error") return;
      const found = terminals.find((t) => t.pmId === pmId && t.status !== "exited") ??
        terminals.find((t) => t.pmId === pmId && t.id === lastId);
      if (!found && lastId !== null) {
        buffer.current?.close();
        setGoneSeq(requestSeq);
        return;
      }
      attach(found ?? (await client.openTerminal(pmId, target, newClientId())).terminal, request);
    } catch (err) {
      fail(err, target, requestSeq);
    }
  };

  return {
    state,
    dispatch,
    buffer,
    pendingFolder,
    setPendingFolder,
    isGone: state.phase === "connecting" && goneSeq === state.requestSeq,
    restartTarget: resolveNextTerminalTarget(folders, state.target),
    open,
    openDesign,
    resume,
    detach,
    end,
    ending,
  };
}

/** Ctrl+` anywhere on the page, except under a dialog that is not the terminal itself. */
export function useTerminalShortcut(onToggle: () => void, disabled: boolean): void {
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.repeat || e.defaultPrevented || !isTerminalToggleShortcut(e) || disabled) return;
      if (document.querySelector('[role="dialog"]') && !document.querySelector('[role="dialog"][data-terminal-pane]')) return;
      e.preventDefault();
      onToggle();
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [onToggle, disabled]);
}
