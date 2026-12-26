import { Group, Panel, Separator } from "react-resizable-panels";
import { cn } from "../lib/utils.ts";
import { PaneGroupContext, usePane, usePaneGroup, type PaneGroupProps, type PaneProps } from "./panes.tsx";

// The wrapper owns handle styling and resets on double-click itself.

/** joint: the boundary of two joined panes, taking no width; gap: a strip of frame between two sheets. */
export type PaneSeam = "joint" | "gap";

export interface PaneHandleProps {
  seam: PaneSeam;
  /** Accessible name of the separator. */
  label: string;
  /** Double-click: the caller clears the remembered width; the adjacent pane returns to its default. */
  onReset: () => void;
}

export function PaneGroup({ id, className, children }: PaneGroupProps): React.ReactElement {
  const group = usePaneGroup();
  return (
    <PaneGroupContext.Provider value={group.context}>
      <Group
        id={id}
        elementRef={group.elementRef}
        groupRef={group.groupRef}
        orientation="horizontal"
        className={cn("min-h-0 min-w-0 flex-1", className)}
        onLayoutChange={group.onLayoutChange}
        onLayoutChanged={group.onLayoutChanged}
      >
        {children}
      </Group>
    </PaneGroupContext.Provider>
  );
}

/** Postcondition: renders a resizable pane that never leaves [minRem, maxRem]. */
export function Pane({ className, children, ...props }: PaneProps): React.ReactElement {
  const pane = usePane(props);
  return (
    <Panel
      id={props.id}
      defaultSize={pane.defaultSize}
      minSize={pane.minSize}
      maxSize={pane.maxSize}
      groupResizeBehavior={pane.resizeBehavior}
      className={cn("flex min-h-0 min-w-0 flex-col", className)}
      onResize={pane.onResize}
    >
      {children}
    </Panel>
  );
}

export function PaneHandle({ seam, label, onReset }: PaneHandleProps): React.ReactElement {
  return (
    <Separator
      aria-label={label}
      data-seam={seam}
      disableDoubleClick
      className="pane-handle cursor-col-resize"
      onDoubleClick={(e) => {
        e.preventDefault();
        onReset();
      }}
    />
  );
}
