import { createContext, useCallback, useContext, useRef, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { terminalTargetOf, type ListTerminalsResponse, type Pm, type ProjectFolder } from "../../shared/index.ts";
import { useClient } from "../device-scope.tsx";
import { guardedQueryFn, useHubQueryClient } from "../query-client.ts";
import {
  invalidateProjectTerminal, isTerminalEligible,
  projectTerminalGenId, projectTerminalKey, resolveNextTerminalTarget,
  terminalTriggerStateOf,
} from "../terminal-model.ts";
import { ProjectTerminalPane, ProjectTerminalTrigger } from "./ProjectTerminalPane.tsx";
import { TERMINAL_STATUS_REFRESH_MS } from "../limits.ts";
import { ConnectingTerminalInput } from "./ConnectingTerminalInput.tsx";
import { useProjectTerminal, useTerminalShortcut } from "../use-project-terminal.ts";
import type TerminalSurface from "./TerminalSurface.tsx";
import type { TerminalInput } from "../terminal-screen.ts";

type Context = { trigger: ReactNode; pane: ReactNode };
const Placement = createContext<Context>({ trigger: null, pane: null });

export function ConversationTerminalSlot({ slot }: { slot: keyof Context }) {
  return useContext(Placement)[slot];
}

type Props = { pm: Pm | null; folders: ProjectFolder[]; readOnly: boolean; children: ReactNode };

export function ConversationTerminal(props: Props) {
  return isTerminalEligible({ ...props, routerActive: false }) && props.pm
    ? <TerminalController {...props} pm={props.pm} /> : props.children;
}

function TerminalController({ pm, folders, readOnly, children }: Props & { pm: Pm }) {
  const client = useClient();
  const qc = useHubQueryClient();
  const input = useRef<TerminalInput | null>(null);
  const [Surface, setSurface] = useState<typeof TerminalSurface | null>(null);
  const [composing, setComposing] = useState(false);
  const focusOnMount = useRef(true);
  const releaseInput = useCallback((focused: boolean) => { focusOnMount.current = focused; }, []);
  const onInputReady = useCallback((handle: TerminalInput | null) => {
    input.current = handle;
    if (focusOnMount.current) handle?.focus();
  }, []);
  const scope = useRef<HTMLDivElement>(null);
  const { state, dispatch, buffer, pendingFolder, setPendingFolder, open, restartTarget, end } = useProjectTerminal({
    pmId: pm.id, folders, onRequest(requestSeq) {
      focusOnMount.current = true;
      if (!Surface) void import("./TerminalSurface.tsx").then(
        (module) => setSurface(() => module.default),
        () => dispatch({ type: "open_failed", requestSeq, message: "Could not load terminal" }),
      );
      setComposing(false);
    },
  });
  const queryKey = projectTerminalKey(client.device, pm.id);
  const list = useQuery<ListTerminalsResponse>({
    queryKey,
    queryFn: guardedQueryFn(qc, projectTerminalGenId(client.device, pm.id), queryKey, () => client.listTerminals(pm.id)),
    enabled: !readOnly && !state.open,
    staleTime: 0,
    refetchOnWindowFocus: true,
    refetchInterval: (q) => !state.open && q.state.data?.terminals.some((s) => s.status === "running") ? TERMINAL_STATUS_REFRESH_MS : false,
  }, qc);
  const running = list.data?.terminals.find((t) => t.status === "running");
  const blocked = readOnly || (!state.open && !!running?.design);
  const trigger = terminalTriggerStateOf({ routerActive: false, pm, readOnly: blocked }, { open: state.open, running: !!running });
  const hide = () => {
    buffer.current?.close();
    setPendingFolder(null);
    dispatch({ type: "hide" });
    void invalidateProjectTerminal(qc, client.device, pm.id);
    scope.current?.closest(".chat-text")?.querySelector<HTMLButtonElement>("[data-terminal-trigger]")?.focus();
  };
  const toggle = () => {
    if (blocked) return;
    if (state.open) return hide();
    const target = running
      ? terminalTargetOf(running)
      : resolveNextTerminalTarget(folders, state.target);
    void open(target, running?.id ?? state.terminalId ?? undefined);
  };
  useTerminalShortcut(toggle, blocked);
  const sendInput = (data: string) => {
    buffer.current?.send(data);
    input.current?.focus();
  };
  const pane = state.open && <div ref={scope} className="contents">
    <ProjectTerminalPane state={state} folders={folders}
      onHide={hide} onSelectFolder={(id) => {
        if (state.status === "running") setPendingFolder(id);
        else void open({ kind: "folder", folderId: id });
      }}
      onEnd={() => void end()} onRestart={() => void open(restartTarget, state.terminalId ?? undefined, state.phase !== "error")}
      onInput={sendInput} onClear={() => input.current?.clear()}>
      {pendingFolder !== null && state.status === "running" && <div role="alert" className="absolute inset-x-0 top-0 z-10 flex items-center gap-2 border-b border-border bg-background px-3 py-2 text-minor">
        <span className="mr-auto">End this shell to switch folders?</span>
        <button className="info-action" onClick={() => setPendingFolder(null)}>Cancel</button>
        <button className="info-action info-action-danger" onClick={() => void open({ kind: "folder", folderId: pendingFolder }, state.terminalId ?? undefined, true)}>End and switch</button>
      </div>}
      {Surface && buffer.current && !composing && state.phase !== "error"
        ? <Surface key={state.requestSeq} id={state.terminalId} buffer={buffer.current} requestSeq={state.requestSeq} onInputReady={onInputReady} dispatch={dispatch} />
        : state.phase === "connecting" && <ConnectingTerminalInput key={state.requestSeq} send={sendInput} paste={(text) => buffer.current?.queuePaste(text)} onRelease={releaseInput} onComposing={setComposing} />}
    </ProjectTerminalPane>
  </div>;
  return <Placement.Provider value={{ trigger: <ProjectTerminalTrigger state={trigger} onToggle={toggle} />, pane }}>{children}</Placement.Provider>;
}
