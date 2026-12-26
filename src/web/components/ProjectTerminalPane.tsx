import { type ReactElement, type ReactNode } from "react";
import { Button } from "../ui/button.tsx";
import { Dialog, DialogContent } from "../ui/dialog.tsx";
import { Square, CircleAlert, Terminal, X } from "../ui/icons.ts";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select.tsx";
import { cn } from "../lib/utils.ts";
import { HEADER_ICON, HEADER_TOOL_CLASS } from "../limits.ts";
import type { ProjectFolder, TerminalDimensions } from "../../shared/index.ts";
import { shouldForwardEscapeToTerminal, terminalExitMessage, terminalHeaderModel, type TerminalPaneState, type TerminalTriggerState } from "../terminal-model.ts";

export interface ProjectTerminalTriggerProps {
  readonly state: TerminalTriggerState;
  readonly onToggle: () => void;
}

export interface ProjectTerminalPaneProps {
  readonly state: TerminalPaneState;
  readonly folders: readonly ProjectFolder[];
  readonly children?: ReactNode;
  readonly outputLines?: readonly string[];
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
  return <Button variant="ghost" size="icon" data-terminal-trigger aria-label={state.label} title={state.label}
    aria-expanded={state.expanded} disabled={state.disabled} onClick={onToggle}
    className={cn(HEADER_TOOL_CLASS, "relative")}>
    <Terminal {...HEADER_ICON} />
    {state.runningDot && <span data-testid="terminal-running-dot" className="absolute top-1 right-1 size-1.5 rounded-full bg-status-active ring-2 ring-background" />}
  </Button>;
}

function TerminalHeader(p: ProjectTerminalPaneProps) {
  const header = terminalHeaderModel(p.state, p.folders);
  return <div className="flex shrink-0 items-center gap-2 pl-[var(--header-gutter-start)] pr-[var(--header-gutter-end)] h-14">
    <Terminal {...HEADER_ICON} className={`${HEADER_ICON.className} shrink-0`} />
    {header.kind === "select" ?
      <Select value={header.selectedKey} onValueChange={(value) => { if (value !== "home") p.onSelectFolder(Number(value)); }}>
        <SelectTrigger variant="plain" aria-label="Project folder"><SelectValue /></SelectTrigger>
        <SelectContent>{header.options.map((opt) => <SelectItem key={opt.key} value={opt.key} title={opt.title}>{opt.label}</SelectItem>)}</SelectContent>
      </Select> : <span title={header.title} className="min-w-0 truncate text-minor font-medium">{header.label}</span>}
    {p.state.phase === "connecting" && <span className="truncate text-xs text-muted-foreground">Connecting…</span>}
    <div className="ml-auto flex shrink-0 items-center gap-1">
      {p.state.phase === "running" && <Button variant="ghost" size="icon" className="touch-slot size-11" aria-label="End" title="End" onClick={p.onEnd}><Square {...HEADER_ICON} /></Button>}
      <Button variant="ghost" size="icon" aria-label="Hide terminal" title="Hide terminal" className="touch-slot size-11" onClick={p.onHide}><X {...HEADER_ICON} /></Button>
    </div>
  </div>;
}

const ACCESSORY_KEYS = [["Ctrl+C", "\x03"], ["Tab", "\t"], ["Esc", "\x1b"], ["↑", "\x1b[A"], ["↓", "\x1b[B"]] as const;

export function ProjectTerminalPane(p: ProjectTerminalPaneProps): ReactElement | null {
  if (!p.state.open) return null;
  const { phase, exitCode } = p.state;
  const recovery = phase === "exited" || phase === "disconnected" || phase === "error";
  const contents = <>
    <div data-terminal-surface className="relative min-h-0 min-w-0 flex-1 overflow-hidden px-5 py-2">
      {p.children ?? <pre className="font-mono text-minor">{p.outputLines?.join("\n")}</pre>}
    </div>
    {recovery && <div role="status" className={cn("flex shrink-0 items-center gap-2 border-t border-border px-4 py-2 text-minor", phase === "exited" && exitCode === 0 ? "bg-background" : "bg-danger-soft")}>
      <CircleAlert className="size-4 shrink-0" />
      <span className="flex-1">{terminalExitMessage(p.state)}</span>
      <Button size="sm" onClick={p.onRestart}>{phase === "error" ? "Retry" : "Restart"}</Button>
    </div>}
    <div className="flex shrink-0 gap-1.5 border-t border-border bg-background px-2 py-1.5">
      {[...ACCESSORY_KEYS, ["Clear", ""]].map(([label, data]) => <button key={label} type="button"
        className="h-11 min-w-0 flex-1 rounded-sm bg-panel text-xs font-medium hover:bg-hover"
        onPointerDown={(e) => e.preventDefault()} onClick={() => data ? p.onInput(data) : p.onClear()}>{label}</button>)}
    </div>
  </>;
  return <Dialog open onOpenChange={(open) => { if (!open) p.onHide(); }}>
    <DialogContent data-terminal-pane fullScreen header={<TerminalHeader {...p} />} title="Terminal"
      onEscapeKeyDown={(e) => { if (shouldForwardEscapeToTerminal({ phase: p.state.phase, focusInsideSurface: !!document.activeElement?.closest("[data-terminal-surface]") })) e.preventDefault(); }}>
      {contents}
    </DialogContent>
  </Dialog>;
}
