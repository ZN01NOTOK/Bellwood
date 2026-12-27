import { useCallback, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import type { PmId, ProjectFolder, TerminalSessionSummary } from "../../../../shared/index.ts";
import type { TerminalInput } from "../../../terminal-screen.ts";
import type { DeviceKey } from "../../../devices.ts";
import { TERMINAL_MISSING, TERMINAL_TAKEN_OVER } from "../../../terminal-input.ts";
import { resolveNextTerminalTarget, terminalHeaderModel } from "../../../terminal-model.ts";
import { useProjectTerminal } from "../../../use-project-terminal.ts";
import type { TerminalHistory } from "./terminal-history.ts";

export interface TerminalProject {
  device: DeviceKey;
  pmId: PmId;
  folders: readonly ProjectFolder[];
  online: boolean;
  history: TerminalHistory;
}

export function useTerminalPage({ device, pmId, folders, online, history }: TerminalProject) {
  const requestedNew = useRef(false);
  const input = useRef<TerminalInput | null>(null);
  const ready = useCallback((next: TerminalInput | null) => { input.current = next; }, []);
  const [designFolder, setDesignFolder] = useState<number | null>(null);
  const { state, dispatch, buffer, isGone, pendingFolder, setPendingFolder, restartTarget, open, openDesign,
    designAvailable, checkDesign, resume, detach, end, ending, endFailed } = useProjectTerminal({
    pmId, folders,
    onRequest: () => {
      const remember = history.claim(device, pmId);
      return (shell: TerminalSessionSummary) => {
        requestedNew.current = false;
        remember(shell);
      };
    },
    onReplaced: (id) => history.forget(device, pmId, id),
  });
  const { phase, terminalId, requestSeq } = state;
  const closed = isGone || phase === "exited" || (phase === "disconnected" && state.errorMessage === TERMINAL_MISSING);
  const disconnected = phase === "disconnected";
  const retry = () => {
    if (!online || ending || endFailed) return;
    const last = requestedNew.current && phase === "error" && !terminalId ? null : history.last(device, pmId);
    if (state.design && state.target) void resume(state.target, terminalId, true);
    else void resume(resolveNextTerminalTarget(folders, last?.target ?? state.target), last?.id ?? null);
  };

  // Keep the old screen mounted but never give its socket or input queue to a new connection.
  const [paused, setPaused] = useState(!online);
  const connectionChanged = useEffectEvent(() => {
    if (!online) {
      detach();
      setDesignFolder(null);
      setPendingFolder(null);
      setPaused(true);
    } else {
      setPaused(false);
      if (closed || ending || endFailed || (state.design && phase === "error")) void checkDesign();
      else if (state.errorMessage !== TERMINAL_TAKEN_OVER) retry();
    }
  });
  useLayoutEffect(() => { connectionChanged(); }, [online]);
  const attached = online && !paused && !closed && !endFailed && (phase === "running" || phase === "connecting");
  const running = attached && phase === "running";
  const selectable = online && !ending && !endFailed && (running || closed);
  const header = terminalHeaderModel(state, folders);
  const title = header.kind === "label" ? header.label : header.options.find((option) => option.key === header.selectedKey)?.label ?? "~";
  const options = folders.length > 1 && header.kind === "select" ? header : null;
  const pending = running && folders.some((folder) => folder.id === pendingFolder) ? pendingFolder : null;
  const folderId = state.target?.kind === "folder" ? state.target.folderId : null;
  const folder = folders.find((f) => f.id === folderId && f.removedAt == null);
  const designFailed = state.design && phase === "error";
  const canDesign = online && !ending && !endFailed && pending === null && (closed || designFailed || (running && !state.design));
  const design = canDesign && folder ? {
    path: folder.path,
    available: designAvailable,
    asking: designAvailable && designFolder === folder.id,
    ask: () => { if (designAvailable) setDesignFolder(folder.id); },
    cancel: () => setDesignFolder(null),
    launch: () => {
      if (!designAvailable || running || designFolder !== folder.id) return;
      setDesignFolder(null);
      requestedNew.current = true;
      void openDesign(folder.id);
    },
  } : null;

  const start = (target: typeof restartTarget) => {
    requestedNew.current = true;
    void open(target);
  };
  const select = (id: number) => {
    if (!selectable || !options || options.selectedKey === String(id) || !folders.some((folder) => folder.id === id)) return;
    if (running) setPendingFolder(id);
    else start({ kind: "folder", folderId: id });
  };
  const confirm = () => {
    if (pending !== null && terminalId && !ending) void open({ kind: "folder", folderId: pending }, terminalId, true);
  };
  return {
    state, title, options, design, designFailed, selectable: selectable && !design?.asking, pending, select, confirm, cancel: () => setPendingFolder(null),
    closed, disconnected, running, ending, endFailed,
    end: () => {
      if (endFailed) setDesignFolder(null);
      void end(true, !!design?.asking);
    },
    clear: () => input.current?.clear(),
    restart: () => start(restartTarget),
    retry: () => { setPaused(false); retry(); },
    screen: buffer.current && phase !== "error" ? {
      id: attached ? terminalId : null, buffer: buffer.current, requestSeq, opening: attached && phase === "connecting",
      onInputReady: ready, dispatch,
    } : null,
  };
}
