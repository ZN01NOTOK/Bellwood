import { useCallback, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import type { DesignTarget, ListTerminalsResponse, PmId, ProjectFolder, TerminalSessionSummary } from "../../../../shared/index.ts";
import type { TerminalInput } from "../../../terminal-screen.ts";
import type { DeviceKey } from "../../../devices.ts";
import { TERMINAL_MISSING, TERMINAL_TAKEN_OVER } from "../../../terminal-input.ts";
import { projectTerminalGenId, projectTerminalKey, resolveNextTerminalTarget, terminalHeaderModel } from "../../../terminal-model.ts";
import { useProjectTerminal } from "../../../use-project-terminal.ts";
import type { TerminalHistory } from "./terminal-history.ts";
import { useClient } from "../../../device-scope.tsx";
import { TERMINAL_STATUS_REFRESH_MS } from "../../../limits.ts";
import { useQuery } from "@tanstack/react-query";
import { guardedQueryFn, useHubQueryClient } from "../../../query-client.ts";

export interface TerminalProject {
  bootId?: string | null;
  deviceName?: string;
  device: DeviceKey;
  pmId: PmId;
  folders: readonly ProjectFolder[];
  online: boolean;
  history: TerminalHistory;
}

export function useTerminalPage({ device, pmId, folders, online, history, bootId, deviceName }: TerminalProject) {
  const requestedNew = useRef(false);
  const input = useRef<TerminalInput | null>(null);
  const ready = useCallback((next: TerminalInput | null) => { input.current = next; }, []);
  const [confirmation, setConfirmation] = useState<{ target: DesignTarget; path: string; id: string | null; name?: string } | null>(null);
  const { state, dispatch, buffer, isGone, pendingFolder, setPendingFolder, restartTarget, open, openDesign,
    destination, destinationPath, designAvailable, checkDesign, resume, detach, end, ending, endFailed } = useProjectTerminal({
    pmId, folders, bootId,
    onRequest: (_, pending) => {
      const remember = history.claim(device, pmId, pending);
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
  const client = useClient();
  const qc = useHubQueryClient();
  const queryKey = projectTerminalKey(client.device, pmId);
  const checking = !!state.cleanupPending && !ending && !endFailed;
  const cleanup = useQuery<ListTerminalsResponse>({
    queryKey,
    queryFn: guardedQueryFn(qc, projectTerminalGenId(client.device, pmId), queryKey, () => client.listTerminals(pmId)),
    enabled: online && checking,
    staleTime: 0,
    refetchInterval: (q) => q.state.data?.recovering || q.state.data?.terminals.some((t) => t.id === terminalId && t.cleanupPending) !== false
      ? TERMINAL_STATUS_REFRESH_MS : false,
  }, qc);
  const observed = cleanup.data?.terminals.find((t) => t.id === terminalId);
  const waiting = checking && (!cleanup.isFetchedAfterMount || cleanup.data?.bootId !== bootId || cleanup.data?.recovering || !!observed?.cleanupPending);
  const retry = () => {
    if (!online || ending || endFailed) return;
    const last = requestedNew.current && !state.design && phase === "error" && !terminalId ? null : history.last(device, pmId);
    const target = last?.target ?? state.target;
    if (last?.design) void resume(last.target, last.id, last.design, last.clientId);
    else if (state.design && target && destination) void resume(target, terminalId, destination);
    else void resume(resolveNextTerminalTarget(folders, target), last?.id ?? null);
  };

  // Keep the old screen mounted but never give its socket or input queue to a new connection.
  const [paused, setPaused] = useState(!online);
  const connectionChanged = useEffectEvent(() => {
    if (!online) {
      detach();
      setConfirmation(null);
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
  const running = attached && !waiting && phase === "running";
  const selectable = online && !waiting && !ending && !endFailed && (running || closed);
  const header = terminalHeaderModel(state, folders);
  const title = header.kind === "label" ? header.label : header.options.find((option) => option.key === header.selectedKey)?.label ?? "~";
  const options = folders.length > 1 && header.kind === "select" ? header : null;
  const pending = running && folders.some((folder) => folder.id === pendingFolder) ? pendingFolder : null;
  const folderId = state.target?.kind === "folder" ? state.target.folderId : null;
  const folder = folders.find((f) => f.id === folderId && f.removedAt == null);
  const designFailed = state.design && phase === "error";
  const available = !!destination && destination.bootId === bootId && destination.folderId === folderId &&
    destination.pmId === pmId && designAvailable && destinationPath === folder?.path;
  const asking = available && confirmation?.target === destination && confirmation.path === folder?.path &&
    confirmation.name === deviceName && confirmation.id === terminalId;
  const canDesign = online && !waiting && !ending && !endFailed && pending === null && (closed || designFailed || (running && !state.design));
  const design = canDesign && folder ? {
    path: folder.path,
    available, asking,
    ask: () => { if (available) setConfirmation({ target: destination, path: folder.path, id: terminalId, name: deviceName }); },
    cancel: () => setConfirmation(null),
    launch: () => {
      if (!asking || running) return;
      setConfirmation(null);
      requestedNew.current = true;
      void openDesign(destination);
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
    waiting, cleanupFailed: observed?.cleanupFailed ?? state.cleanupFailed, designBoot: destination?.bootId,
    end: () => {
      if (endFailed) setConfirmation(null);
      void end(true, design?.asking ? destination : undefined);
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
