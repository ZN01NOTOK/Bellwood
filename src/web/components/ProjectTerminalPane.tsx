// Invariant: renders the quiet conversation-header trigger and the collapsible, vertically resizable warm-paper bottom terminal pane on desktop (or full-screen touch sheet on mobile) with zero resting layout footprint.
import type * as React from "react";
import type { ProjectFolder, TerminalDimensions } from "../../shared/index.ts";
import type { TerminalPaneState, TerminalTriggerState } from "../terminal-model.ts";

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
  readonly outputLines: readonly string[];
  readonly onResizeHeightPx: (nextHeightPx: number) => void;
  readonly onCommitHeightPx: (nextHeightPx: number) => void;
  readonly onResetHeight: () => void;
  readonly onHide: () => void;
  readonly onEnd: () => void;
  readonly onRestart: () => void;
  readonly onClear: () => void;
  readonly onSelectFolder: (folderId: number) => void;
  readonly onInput: (data: string) => void;
  readonly onResize: (dims: TerminalDimensions) => void;
}

/**
 * Postcondition: renders nothing when state.visible is false; otherwise renders one 32px ghost Terminal icon button with aria-expanded and a running status dot only while state.runningDot is true.
 */
export function ProjectTerminalTrigger(_props: ProjectTerminalTriggerProps): React.ReactElement | null {
  throw new Error("Not implemented");
}

/**
 * Postcondition: renders null when state.open is false (0px footprint); on desktop renders an inline resizable warm-paper bottom pane with a horizontal separator and no modal dialog or scrim; on mobile renders a fullScreen sheet with a single-row 44px touch accessory bar.
 */
export function ProjectTerminalPane(_props: ProjectTerminalPaneProps): React.ReactElement | null {
  throw new Error("Not implemented");
}
