import { DESIGN } from "../../../../shared/terminal.ts";
import { terminalExitMessage } from "../../../terminal-model.ts";
import { TargetButton, TargetIconButton } from "../../../ui/button.tsx";
import { EndBar, LoadFailed } from "../../../ui/empty.tsx";
import { MenuChoice } from "../../../ui/menu.tsx";
import { TargetPanel } from "../../../ui/panel.tsx";
import { PermissionStrip, Strip } from "../../../ui/strip.tsx";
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
  const { state, title, options, pending, screen, design } = page;
  const id = `${project.device}:${project.pmId}:${state.requestSeq}`;
  const foot = !project.online ? (
    <EndBar id={id}>Offline</EndBar>
  ) : page.ending ? (
    <EndBar id={id}>Ending terminal…</EndBar>
  ) : page.endFailed ? (
    <EndBar id={id} action={{ label: "Retry end", onClick: page.end }}>Couldn’t end terminal</EndBar>
  ) : page.waiting ? (
    <EndBar id={id}>{page.cleanupFailed ? "Terminal cleanup failed. Retrying automatically." : "Cleaning up terminal…"}</EndBar>
  ) : design?.asking ? (
    <PermissionStrip
      id={`${id}:design:${page.running}`} takeFocus stops={page.running}
      deny={{ label: "Cancel", onClick: design.cancel }}
      allow={page.running ? { label: "End", onClick: page.end } : { label: "Open", onClick: design.launch }}
      details={`${project.deviceName}\n${design.path}\n${page.running ? "This stops any work in this terminal." : "Uses the CLI account and project settings."}`}
    >
      {page.running ? `End this terminal to make room for ${DESIGN.name}?` :
        `Open ${DESIGN.command} in a separate ${DESIGN.cli} session? Submitting the draft can publish project content online without another prompt.`}
    </PermissionStrip>
  ) : page.designFailed ? (
    <EndBar id={id} action={{ label: "Check terminal", onClick: page.retry }}>
      <span title={state.errorMessage ?? undefined}>Couldn’t open {DESIGN.name}. Check the CLI and terminal before retrying.</span>
    </EndBar>
  ) : page.closed ? (
    <EndBar id={id} action={{ label: state.design ? "Open shell" : "Restart", onClick: page.restart }}>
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
  ) : state.design && page.running ? (
    <Strip news>Verify the account and built-in {DESIGN.command} (v2.1.265+) before submitting. Export a PNG and use Add files in the original chat.</Strip>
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
          {design && <TargetButton size="small" aria-label={DESIGN.name} off={!design.available || design.asking} onClick={design.ask}
            title={design.available ? DESIGN.name : `${DESIGN.name} unavailable. Check the app and CLI on this computer.`}>Design</TargetButton>}
          <TargetIconButton aria-label="Clear terminal" disabled={!screen || screen.opening} onClick={page.clear}><Eraser /></TargetIconButton>
          <TargetIconButton aria-label="End terminal" disabled={!page.running || page.ending} aria-busy={page.ending} onClick={page.end}><Square /></TargetIconButton>
        </>
      }
      foot={foot}
    >
      {screen && (
        <TargetTerminal
          design={state.design ? page.designBoot : undefined}
          id={screen.id}
          buffer={screen.buffer}
          requestSeq={screen.requestSeq}
          opening={screen.opening}
          onInputReady={screen.onInputReady}
          dispatch={screen.dispatch}
        />
      )}
      {state.phase === "error" && !page.designFailed && project.online && (
        <LoadFailed onRetry={page.retry}><span title={state.errorMessage ?? undefined}>Couldn’t open a terminal</span></LoadFailed>
      )}
    </TargetPanel>
  );
}
