// Invariant: renders the quiet conversation-header trigger and the collapsible, vertically resizable warm-paper bottom terminal pane on desktop (or full-screen touch sheet on mobile) with zero resting layout footprint.
import { useRef, type ReactElement, type ReactNode } from "react";
import { Button } from "../ui/button.tsx";
import { Dialog, DialogContent } from "../ui/dialog.tsx";
import { CircleAlert, Terminal, X } from "../ui/icons.ts";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select.tsx";
import { cn } from "../lib/utils.ts";
import { HEADER_ICON, TERMINAL_PANE_KEY_STEP_PX } from "../limits.ts";
import type { ProjectFolder, TerminalDimensions } from "../../shared/index.ts";
import { shouldForwardEscapeToTerminal, type TerminalPaneState, type TerminalTriggerState } from "../terminal-model.ts";

export interface ProjectTerminalTriggerProps {
  readonly state: TerminalTriggerState;
  readonly onToggle: () => void;
}

export interface ProjectTerminalPaneProps {
  readonly state: TerminalPaneState;
  readonly folders: readonly ProjectFolder[];
  readonly mobile: boolean;
  readonly heightPx: number;
  readonly minHeightPx: number;
  readonly maxHeightPx: number;
  readonly children?: ReactNode;
  readonly outputLines?: readonly string[];
  readonly onResizeHeightPx: (nextHeightPx: number) => void;
  readonly onCommitHeightPx: (nextHeightPx: number) => void;
  readonly onResetHeight: () => void;
  readonly onHide: () => void;
  readonly onEnd: () => void;
  readonly onRestart: () => void;
  readonly onClear: () => void;
  readonly onSelectFolder: (folderId: number) => void;
  readonly onInput: (data: string) => void;
  readonly onResize?: (dims: TerminalDimensions) => void;
}

export function ProjectTerminalTrigger({ state, onToggle }: ProjectTerminalTriggerProps): ReactElement | null {
  if (!state.visible) return null;
  return <Button variant="ghost" size="icon-sm" data-terminal-trigger aria-label={state.label} title={state.label}
    aria-expanded={state.expanded} disabled={state.disabled} onClick={onToggle}
    className={cn("relative size-7 shrink-0 text-muted-foreground hover:text-foreground pointer-coarse:size-8", state.expanded && "bg-hover text-foreground")}>
    <Terminal {...HEADER_ICON} />
    {state.runningDot && <span data-testid="terminal-running-dot" className="absolute top-1 right-1 size-1.5 rounded-full bg-status-active ring-2 ring-background" />}
  </Button>;
}

function HeightHandle(p: ProjectTerminalPaneProps) {
  const drag = useRef<{ y: number; height: number } | null>(null);
  const bounded = (value: number) => Math.min(p.maxHeightPx, Math.max(p.minHeightPx, value));
  return <div role="separator" aria-label="Resize terminal" aria-orientation="horizontal" tabIndex={0}
    aria-valuenow={Math.round(p.heightPx)} aria-valuemin={Math.floor(p.minHeightPx)} aria-valuemax={Math.ceil(p.maxHeightPx)}
    className="group absolute inset-x-0 -top-[0.1875rem] z-20 flex h-1.5 touch-none cursor-row-resize items-center justify-center"
    onKeyDown={(e) => {
      if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
      e.preventDefault();
      p.onCommitHeightPx(bounded(p.heightPx + (e.key === "ArrowUp" ? 1 : -1) * TERMINAL_PANE_KEY_STEP_PX));
    }}
    onDoubleClick={p.onResetHeight}
    onPointerDown={(e) => {
      if (e.button !== 0) return;
      drag.current = { y: e.clientY, height: p.heightPx };
      e.currentTarget.setPointerCapture(e.pointerId);
    }}
    onPointerMove={(e) => {
      if (drag.current) p.onResizeHeightPx(bounded(drag.current.height + drag.current.y - e.clientY));
    }}
    onPointerUp={(e) => {
      if (drag.current) p.onCommitHeightPx(bounded(drag.current.height + drag.current.y - e.clientY));
      drag.current = null;
    }} onLostPointerCapture={() => { drag.current = null; }}>
    <span className="h-0.5 w-10 rounded-full group-hover:bg-border-strong group-focus-visible:bg-border-focus group-active:bg-border-focus" />
  </div>;
}

function TerminalHeader(p: ProjectTerminalPaneProps) {
  const folder = p.folders.find((f) => f.id === p.state.folderId) ?? p.folders[0];
  const name = (f: ProjectFolder) => f.path.split(/[\\/]/).filter(Boolean).at(-1) ?? f.path;
  return <div className={cn("flex shrink-0 items-center gap-3 border-b border-border bg-panel px-4", p.mobile ? "h-14" : "h-9")}>
    <Terminal {...HEADER_ICON} className={`${HEADER_ICON.className} shrink-0`} />
    {p.folders.length > 1 && folder ?
      <Select value={String(folder.id)} onValueChange={(id) => p.onSelectFolder(Number(id))}>
        <SelectTrigger variant="plain" aria-label="Project folder"><SelectValue /></SelectTrigger>
        <SelectContent>{p.folders.map((f) => <SelectItem key={f.id} value={String(f.id)}>{name(f)}</SelectItem>)}</SelectContent>
      </Select> : <span title={folder?.path} className="min-w-0 truncate text-minor font-semibold">{folder && name(folder)}</span>}
    {p.state.phase === "connecting" && <span className="truncate text-xs text-muted-foreground">Connecting…</span>}
    <div className="ml-auto flex shrink-0 items-center gap-2">
      {!p.mobile && <button className="info-action" onClick={p.onClear}>Clear</button>}
      {p.state.phase === "running" && <button className={cn("info-action info-action-danger", p.mobile && "min-h-11 min-w-11")} onClick={p.onEnd}>End</button>}
      <Button variant="ghost" size="icon-sm" aria-label="Hide terminal" title="Hide terminal" className={p.mobile ? "size-11" : "size-7"} onClick={p.onHide}><X {...HEADER_ICON} /></Button>
    </div>
  </div>;
}

const ACCESSORY_KEYS = [["Ctrl+C", "\x03"], ["Tab", "\t"], ["Esc", "\x1b"], ["↑", "\x1b[A"], ["↓", "\x1b[B"]] as const;

export function ProjectTerminalPane(p: ProjectTerminalPaneProps): ReactElement | null {
  if (!p.state.open) return null;
  const { phase, exitCode, errorMessage } = p.state;
  const recovery = phase === "exited" || phase === "disconnected" || phase === "error";
  const contents = <>
    <div data-terminal-surface className="relative min-h-0 min-w-0 flex-1 overflow-hidden px-3 py-2">
      {p.children ?? <pre className="font-mono text-minor">{p.outputLines?.join("\n")}</pre>}
    </div>
    {recovery && <div role="status" className={cn("flex shrink-0 items-center gap-2 border-t border-border px-4 py-2 text-minor", phase === "exited" && exitCode === 0 ? "bg-background" : "bg-danger-soft")}>
      <CircleAlert className="size-4 shrink-0" />
      <span className="flex-1">{errorMessage ?? (exitCode === null ? "Shell exited" : `Shell exited with code ${exitCode}`)}</span>
      <Button size="sm" onClick={p.onRestart}>{phase === "error" ? "Retry" : "Restart"}</Button>
    </div>}
    {p.mobile && <div className="flex shrink-0 gap-1.5 border-t border-border bg-background px-2 py-1.5">
      {[...ACCESSORY_KEYS, ["Clear", ""]].map(([label, data]) => <button key={label} type="button"
        className="h-11 min-w-0 flex-1 rounded-sm bg-panel text-xs font-medium hover:bg-hover"
        onPointerDown={(e) => e.preventDefault()} onClick={() => data ? p.onInput(data) : p.onClear()}>{label}</button>)}
    </div>}
  </>;
  return p.mobile ? <Dialog open onOpenChange={(open) => { if (!open) p.onHide(); }}>
    <DialogContent data-terminal-pane fullScreen fullScreenHeader={<TerminalHeader {...p} />} title="Terminal"
      onEscapeKeyDown={(e) => { if (shouldForwardEscapeToTerminal({ phase: p.state.phase, focusInsideSurface: !!document.activeElement?.closest("[data-terminal-surface]") })) e.preventDefault(); }}>
      {contents}
    </DialogContent>
  </Dialog> : <section aria-label="Terminal" data-terminal-pane style={{ height: p.heightPx }} className="relative flex min-w-0 shrink-0 flex-col border-t border-border bg-panel">
    <HeightHandle {...p} /><TerminalHeader {...p} />{contents}
  </section>;
}
