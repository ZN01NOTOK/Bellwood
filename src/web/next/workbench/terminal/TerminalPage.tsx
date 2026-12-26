import { terminalExitMessage } from "../../../terminal-model.ts";
import { TargetIconButton } from "../../../ui/button.tsx";
import { EndBar, LoadFailed } from "../../../ui/empty.tsx";
import { MenuChoice } from "../../../ui/menu.tsx";
import { TargetPanel } from "../../../ui/panel.tsx";
import { PermissionStrip } from "../../../ui/strip.tsx";
import { Eraser, Square } from "../../../ui/target-icons.ts";
import { TargetTerminal } from "../../../ui/terminal.tsx";
import { useTerminalPage } from "./use-terminal-page.ts";
import type { TerminalProject } from "./use-terminal-page.ts";

export function TerminalPage({ project, onBack, onClose }: {
  project: TerminalProject;
  onBack: (() => void) | undefined;
  onClose: () => void;
}) {
  const page = useTerminalPage(project);
  const { state, title, options, pending, screen } = page;
  const id = `${project.device}:${project.pmId}:${state.requestSeq}`;
  const foot = !project.online ? (
    <EndBar id={id}>Offline</EndBar>
  ) : page.closed ? (
    <EndBar id={id} action={{ label: "Restart", onClick: page.restart }}>
      <span title={terminalExitMessage(state)}>The terminal closed</span>
    </EndBar>
  ) : page.disconnected ? (
    <EndBar id={id} action={{ label: "Try again", onClick: page.retry }}>
      <span title={state.errorMessage ?? undefined}>Terminal disconnected</span>
    </EndBar>
  ) : pending !== null ? (
    <PermissionStrip id={`${id}:${pending}`} stops deny={{ label: "Cancel", onClick: page.cancel }} allow={{ label: "End", onClick: page.confirm }}>
      End this shell to switch folders?
    </PermissionStrip>
  ) : null;
  return (
    <TargetPanel
      title={title}
      mode="fill"
      terminal
      onBack={onBack}
      onClose={onClose}
      titleMenu={options?.options.map((option) => (
        <MenuChoice
          key={option.key}
          checked={option.key === options.selectedKey}
          name={option.label}
          disabled={!page.selectable}
          onSelect={() => page.select(Number(option.key))}
        />
      ))}
      actions={
        <>
          <TargetIconButton aria-label="Clear terminal" disabled={!screen || screen.opening} onClick={page.clear}><Eraser /></TargetIconButton>
          <TargetIconButton aria-label="End terminal" disabled={!page.running || page.ending} aria-busy={page.ending} onClick={page.end}><Square /></TargetIconButton>
        </>
      }
      foot={foot}
    >
      {screen && (
        <TargetTerminal
          id={screen.id}
          buffer={screen.buffer}
          requestSeq={screen.requestSeq}
          opening={screen.opening}
          onInputReady={screen.onInputReady}
          dispatch={screen.dispatch}
        />
      )}
      {state.phase === "error" && project.online && (
        <LoadFailed onRetry={page.retry}><span title={state.errorMessage ?? undefined}>Couldn’t open a terminal</span></LoadFailed>
      )}
    </TargetPanel>
  );
}
