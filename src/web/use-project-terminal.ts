import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createStore, useStore } from "zustand";
import type { DesignTarget, PmId, ProjectFolder, TerminalId, TerminalSessionSummary, TerminalTarget } from "../shared/index.ts";
import { useClient } from "./device-scope.tsx";
import { newClientId } from "./format.ts";
import { useHubQueryClient } from "./query-client.ts";
import { TerminalInputBuffer } from "./terminal-input.ts";
import {
  INITIAL_TERMINAL_PANE_STATE, invalidateProjectTerminal, isTerminalToggleShortcut, reduceTerminalState, resolveNextTerminalTarget, terminalOpenErrorMessage,
  type TerminalUiEvent,
} from "./terminal-model.ts";

interface ProjectTerminalOptions {
  readonly bootId?: string | null;
  readonly pmId: PmId;
  readonly folders: readonly ProjectFolder[];
  /** Runs before each request, while the screen of the last one is still up. */
  readonly onRequest?: (requestSeq: number, pending?: { design: DesignTarget; clientId: string }) => void | ((terminal: TerminalSessionSummary) => void);
  /** Hears that a shell was ended to make room for the next one. */
  readonly onReplaced?: (id: TerminalId) => void;
}

/** The shell of one project: what is asked of its computer, what is typed meanwhile, and what became of it. */
export function useProjectTerminal({ pmId, folders, onRequest, onReplaced, bootId }: ProjectTerminalOptions) {
  const client = useClient();
  const qc = useHubQueryClient();
  const [store] = useState(() => createStore(() => INITIAL_TERMINAL_PANE_STATE));
  const state = useStore(store);
  const dispatch = useCallback((event: TerminalUiEvent) => store.setState(reduceTerminalState(store.getState(), event), true), [store]);
  const seq = useRef(0);
  const buffer = useRef<TerminalInputBuffer | null>(null);
  const [pendingFolder, setPendingFolder] = useState<number | null>(null);
  const [goneSeq, setGoneSeq] = useState(0);
  const [designAvailable, setDesignAvailable] = useState(false);
  const [attachedTarget, setAttachedTarget] = useState<{ binding: DesignTarget; path: string }>();
  const destination = attachedTarget?.binding;
  const detach = useCallback(() => {
    seq.current++;
    buffer.current?.close();
  }, []);
  useLayoutEffect(() => detach, [detach]);

  const refresh = () => void invalidateProjectTerminal(qc, client.device, pmId);
  const begin = (target: TerminalTarget, design?: true, pending?: { design: DesignTarget; clientId: string }) => {
    setPendingFolder(null);
    const requestSeq = ++seq.current;
    buffer.current?.close();
    buffer.current = new TerminalInputBuffer((message) => dispatch({ type: "open_failed", requestSeq, message }));
    const remember = onRequest?.(requestSeq, pending);
    dispatch({ type: "open_requested", pmId, target, requestSeq, design });
    return { requestSeq, remember };
  };
  const attach = (terminal: TerminalSessionSummary, { requestSeq, remember }: ReturnType<typeof begin>) => {
    if (terminal.pmId !== pmId) throw new Error("Unexpected terminal project");
    const binding = terminal.designTarget;
    const matches = binding && binding.bootId === bootId && binding.pmId === pmId && binding.folderId === terminal.folderId &&
      folders.some((f) => f.id === terminal.folderId && f.path === terminal.cwd && f.removedAt == null);
    if (terminal.design && !matches) throw new Error("Unexpected Design destination");
    if (remember) remember(terminal);
    if (seq.current !== requestSeq) return;
    setAttachedTarget(matches ? { binding, path: terminal.cwd } : undefined);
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
  const [failedEnd, setFailedEnd] = useState<{ id: string; intent?: DesignTarget | string }>();
  const end = async (keepOutput = false, switchingToDesign?: DesignTarget) => {
    const id = failedEnd?.id ?? state.terminalId;
    if (!id || ending) return;
    const intent = failedEnd ? failedEnd.intent : state.design ? destination?.bootId : switchingToDesign;
    if (state.design && !intent) return;
    const requestSeq = seq.current;
    setPendingFolder(null);
    setEnding(true);
    try {
      await (intent ? client.endTerminal(id, intent) : client.endTerminal(id)).catch(async (err) => {
        // A lost End response can leave a retry pointing at a terminal already removed.
        if (!failedEnd || err?.status !== 404) throw err;
        const list = await client.listTerminals(pmId);
        if (intent && list.bootId !== (typeof intent === "string" ? intent : intent.bootId)) throw err;
        if (requestSeq === seq.current) setDesignAvailable(!!bootId && list.bootId === bootId && list.designAvailable === true);
        if (list.recovering || list.terminals.some((t) => t.id === id || t.status !== "exited")) throw err;
      });
      onReplaced?.(id);
      refresh();
      if (seq.current !== requestSeq && (!keepOutput || store.getState().terminalId !== id)) return;
      setFailedEnd(undefined);
      buffer.current?.close();
      if (keepOutput) dispatch({ type: "exited", terminalId: id, reason: "user_ended", signal: null, exitCode: null });
      else dispatch({ type: "ended", terminalId: id });
    } catch (error) {
      if (seq.current !== requestSeq && (!keepOutput || store.getState().terminalId !== id)) return;
      if (!failedEnd && switchingToDesign && error instanceof Error && "code" in error && error.code === "unavailable") {
        setDesignAvailable(false);
        return;
      }
      if (keepOutput) setFailedEnd({ id, intent });
      if (keepOutput) buffer.current?.close();
      dispatch({ type: "disconnected", terminalId: id, message: "Could not end terminal" });
    } finally {
      setEnding(false);
    }
  };

  const openDesign = async (design: DesignTarget) => {
    if (!designAvailable || ending || failedEnd || design !== destination) return;
    const { folderId } = design;
    const target = { kind: "folder", folderId } as const;
    const clientId = newClientId();
    const request = begin(target, true, { design, clientId });
    try {
      const { terminal } = await client.openTerminal(pmId, target, clientId, design);
      if (!terminal.design || terminal.designTarget?.key !== design.key) throw new Error("Unexpected Design terminal");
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
        if (state.design && !destination) throw new Error("Missing Design target");
        const stop = state.design ? client.endTerminal(previousId, destination?.bootId) : client.endTerminal(previousId);
        await stop.catch((err) => { if (err?.status !== 404) throw err; });
        onReplaced?.(previousId);
      }
      if (seq.current !== requestSeq) return;
      const previous = !restart && previousId ? (await client.listTerminals(pmId)).terminals.find((t) => t.id === previousId) : null;
      if (seq.current !== requestSeq) return;
      const shell = previous ?? (await client.openTerminal(pmId, target, newClientId())).terminal;
      if (shell.design) throw new Error("Expected an ordinary shell");
      attach(shell, request);
    } catch (err) {
      fail(err, target, requestSeq);
    }
  };

  const checkDesign = async () => {
    const requestSeq = seq.current;
    setDesignAvailable(false);
    const list = await client.listTerminals(pmId).catch(() => null);
    if (requestSeq === seq.current) setDesignAvailable(!!bootId && list?.bootId === bootId && list.designAvailable === true);
  };

  /** Looks before it starts anything. A shell that this window remembers and its computer no longer has is reported as gone, not replaced. */
  const resume = async (target: TerminalTarget, lastId: TerminalId | null, design?: DesignTarget, clientId?: string) => {
    const request = begin(target, design ? true : undefined);
    setDesignAvailable(false);
    const { requestSeq } = request;
    try {
      const list = await client.listTerminals(pmId, clientId);
      if (seq.current !== requestSeq || store.getState().phase === "error") return;
      if ((list.bootId && list.bootId !== bootId) || (design && (design.bootId !== bootId || list.bootId !== bootId))) {
        throw new Error("Terminal instance changed");
      }
      if (list.recovering) {
        buffer.current?.close();
        dispatch({ type: "open_failed", requestSeq, message: "Terminal cleanup is still pending" });
        return;
      }
      setDesignAvailable(!!bootId && list.bootId === bootId && list.designAvailable === true);
      const matches = list.terminals.filter((t) => t.pmId === pmId);
      const expected = lastId ?? list.receiptId;
      const found = expected || design ? matches.find((t) => t.id === expected && (!design || (t.design && t.designTarget?.key === design.key)))
        : matches.find((t) => t.cleanupPending || t.status !== "exited");
      if (!found && (lastId !== null || design)) {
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
    destination,
    destinationPath: attachedTarget?.path,
    designAvailable,
    checkDesign,
    resume,
    detach,
    end,
    ending,
    endFailed: !!failedEnd,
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
