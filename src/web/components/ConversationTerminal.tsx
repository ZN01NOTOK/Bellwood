import { createContext, useCallback, useContext, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { terminalTargetOf, type ListTerminalsResponse, type Pm, type ProjectFolder } from "../../shared/index.ts";
import { useClient } from "../device-scope.tsx";
import { guardedQueryFn, useHubQueryClient } from "../query-client.ts";
import { readRootRemPx } from "../shell-layout.ts";
import {
  clampTerminalPaneHeightPx, invalidateProjectTerminal, isTerminalEligible,
  projectTerminalGenId, projectTerminalKey, readTerminalPaneHeightRem, resolveNextTerminalTarget,
  TERMINAL_HEIGHT_STORAGE_KEY, terminalTriggerStateOf,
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

type Props = { pm: Pm | null; folders: ProjectFolder[]; readOnly: boolean; mobile: boolean; children: ReactNode };

export function ConversationTerminal(props: Props) {
  return isTerminalEligible({ ...props, routerActive: false }) && props.pm
    ? <TerminalController {...props} pm={props.pm} /> : props.children;
}

function TerminalController({ pm, folders, readOnly, mobile, children }: Props & { pm: Pm }) {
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
  const [bodyHeight, setBodyHeight] = useState(0);
  const [rem, setRem] = useState(readRootRemPx);
  const [preferred, setPreferred] = useState<number | null>(null);
  const [dragged, setDragged] = useState(false);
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
  const trigger = terminalTriggerStateOf({ routerActive: false, pm, readOnly }, { open: state.open, running: !!running });
  const hide = () => {
    buffer.current?.close();
    setPendingFolder(null);
    dispatch({ type: "hide" });
    void invalidateProjectTerminal(qc, client.device, pm.id);
    scope.current?.closest(".chat-text")?.querySelector<HTMLButtonElement>("[data-terminal-trigger]")?.focus();
  };
  const toggle = () => {
    if (readOnly) return;
    if (state.open) return hide();
    let saved: number | null = null;
    try { saved = readTerminalPaneHeightRem(window.localStorage); } catch {}
    setPreferred(saved);
    setDragged(saved !== null);
    const target = running
      ? terminalTargetOf(running)
      : resolveNextTerminalTarget(folders, state.target);
    void open(target, running?.id ?? state.terminalId ?? undefined);
  };
  useTerminalShortcut(toggle, readOnly);
  useLayoutEffect(() => {
    if (mobile || !state.open) return;
    const chat = scope.current?.closest(".chat-text");
    const header = chat?.querySelector("header");
    if (!chat || !header) return;
    const viewport = chat.closest<HTMLElement>(".desktop-viewport");
    const initialScroll = viewport?.scrollLeft ?? 0;
    let adjusted = initialScroll;
    const measure = () => {
      setBodyHeight(chat.getBoundingClientRect().bottom - header.getBoundingClientRect().bottom);
      setRem(readRootRemPx());
      const panel = viewport?.querySelector('[data-panel][id="panel"]');
      if (viewport && panel) {
        const overflow = panel.getBoundingClientRect().right - viewport.getBoundingClientRect().right;
        if (overflow > 0 && chat.getBoundingClientRect().width + panel.getBoundingClientRect().width <= viewport.clientWidth) {
          viewport.scrollLeft += overflow;
          adjusted = viewport.scrollLeft;
        }
      }
    };
    measure();
    const resize = new ResizeObserver(measure);
    resize.observe(chat);
    resize.observe(header);
    if (viewport) resize.observe(viewport);
    return () => {
      resize.disconnect();
      if (viewport && viewport.scrollLeft === adjusted) viewport.scrollLeft = initialScroll;
    };
  }, [mobile, state.open]);
  const height = clampTerminalPaneHeightPx({ preferredRem: preferred, bodyHeightPx: bodyHeight, remPx: rem, dragged });
  const changeHeight = (px: number, commit: boolean) => {
    setDragged(true);
    setPreferred(px / rem);
    if (commit) try { localStorage.setItem(TERMINAL_HEIGHT_STORAGE_KEY, String(px / rem)); } catch {}
  };
  const sendInput = (data: string) => {
    buffer.current?.send(data);
    input.current?.focus();
  };
  const pane = state.open && <div ref={scope} className="contents">
    <ProjectTerminalPane state={state} folders={folders} mobile={mobile} {...height}
      onResizeHeightPx={(px) => changeHeight(px, false)} onCommitHeightPx={(px) => changeHeight(px, true)}
      onResetHeight={() => { setPreferred(null); setDragged(false); try { localStorage.removeItem(TERMINAL_HEIGHT_STORAGE_KEY); } catch {} }}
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
