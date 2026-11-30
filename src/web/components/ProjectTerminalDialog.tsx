// Invariant: renders the quiet conversation-header trigger and the on-demand floating warm-paper terminal sheet without adding resting layout chrome.
import type * as React from "react";
import type { ProjectFolder, TerminalDimensions } from "../../shared/index.ts";
import type { TerminalDialogState, TerminalTriggerState } from "../terminal-model.ts";

export interface ProjectTerminalTriggerProps {
  readonly state: TerminalTriggerState;
  readonly onOpen: () => void;
}

export interface ProjectTerminalDialogProps {
  readonly state: TerminalDialogState;
  readonly folders: readonly ProjectFolder[];
  readonly mobile: boolean;
  readonly outputLines: readonly string[];
  readonly onHide: () => void;
  readonly onEnd: () => void;
  readonly onRestart: () => void;
  readonly onClear: () => void;
  readonly onSelectFolder: (folderId: number) => void;
  readonly onInput: (data: string) => void;
  readonly onResize: (dims: TerminalDimensions) => void;
}

/**
 * Postcondition: renders nothing when state.visible is false; otherwise renders one 32px ghost Terminal icon button with a running status dot only while state.running is true.
 */
export function ProjectTerminalTrigger(props: ProjectTerminalTriggerProps): React.ReactElement | null {
  throw new Error("Not implemented");
}

/**
 * Postcondition: renders the desktop DialogContent sheet or mobile fullScreen terminal with folder header, warm-paper canvas, exited/error recovery strip, and mobile touch accessory keys.
 */
export function ProjectTerminalDialog(props: ProjectTerminalDialogProps): React.ReactElement | null {
  throw new Error("Not implemented");
}
