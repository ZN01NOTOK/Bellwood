// Invariant: side-chat triggers carry zero explanatory subtext and preserve composer-row vertical geometry.
import type * as React from "react";

export interface SideChatHeaderButtonProps {
  openCount: number;
  disabled: boolean;
  busy?: boolean;
  onStartSideChat: () => void;
}

export interface BusyDraftSideChatButtonProps {
  visible: boolean;
  disabled?: boolean;
  onMoveDraftToSideChat: () => void;
}

/**
 * Precondition: rendered in the main PM conversation header beside WorkPanelToggle when the PM has an active project.
 * Postcondition: renders a 32px ghost icon button ("New side chat") with an optional status dot when openCount > 0.
 */
export function SideChatHeaderButton(props: SideChatHeaderButtonProps): React.ReactElement | null {
  void props;
  throw new Error("Not implemented");
}

/**
 * Precondition: rendered inside the main composer action row beside Send when the PM is busy and the user has a draft or staged files.
 * Postcondition: renders a compact icon button ("Move draft to side chat") matching Send height so composer-dock alignment stays unchanged.
 */
export function BusyDraftSideChatButton(props: BusyDraftSideChatButtonProps): React.ReactElement | null {
  void props;
  throw new Error("Not implemented");
}
