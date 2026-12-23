import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { Group, Panel, Separator, useGroupRef, type Layout, type LayoutChangedMeta } from "react-resizable-panels";
import { SHELL_GAP_PX } from "../limits.ts";
import { cn } from "../lib/utils.ts";
import { readRootRemPx } from "../shell-layout.ts";

// Invariant: sizes cross this boundary in rem; the wrapper owns handle styling and resets on double-click itself.

export interface PaneGroupProps {
  /** Unique within the page; becomes the element id. */
  id: string;
  className?: string;
  children: React.ReactNode;
}

export interface PaneProps {
  id: string;
  /** Preferred width, usually the remembered width. Omitted on flexible panes. */
  defaultRem?: number;
  minRem?: number;
  maxRem?: number;
  /** Called once when a user drag or keyboard resize ends, with the new width in rem. */
  onCommit?: (rem: number) => void;
  className?: string;
  children: React.ReactNode;
}

/** joint: the boundary of two joined panes, taking no width; gap: a strip of frame between two sheets. */
export type PaneSeam = "joint" | "gap";

export interface PaneHandleProps {
  seam: PaneSeam;
  /** Accessible name of the separator. */
  label: string;
  /** Double-click: the caller clears the remembered width; the adjacent pane returns to its default. */
  onReset: () => void;
}

type CommitListener = (layout: Layout, availablePx: number) => void;

type PaneSpec = Pick<PaneProps, "id" | "defaultRem" | "minRem" | "maxRem">;

interface PaneGeometry {
  panes: readonly PaneSpec[];
  availablePx: number;
  remPx: number;
}

const PaneGroupContext = createContext<{
  registerCommit: (id: string, onCommit: CommitListener) => () => void;
  registerSpec: (spec: PaneSpec) => () => void;
} | null>(null);

function measureAvailableAxisPx(groupEl: HTMLElement | null): number {
  if (!groupEl) return 0;
  const totalWidth = groupEl.getBoundingClientRect().width || groupEl.offsetWidth;
  const gaps = groupEl.querySelectorAll(':scope > [data-separator][data-seam="gap"]').length;
  return Math.max(0, totalWidth - gaps * SHELL_GAP_PX);
}

function sameGeometry(previous: PaneGeometry, panes: readonly PaneSpec[], availablePx: number, remPx: number): boolean {
  return previous.availablePx === availablePx && previous.remPx === remPx && previous.panes.length === panes.length &&
    panes.every((pane, i) => {
      const old = previous.panes[i];
      return old?.id === pane.id && old.defaultRem === pane.defaultRem && old.minRem === pane.minRem &&
        old.maxRem === pane.maxRem;
    });
}

function layoutsClose(a: Layout, b: Layout): boolean {
  const keys = Object.keys(b);
  if (Object.keys(a).length !== keys.length) return false;
  for (const k of keys) {
    if (Math.abs((a[k] ?? 0) - (b[k] ?? 0)) > 1e-4) return false;
  }
  return true;
}

// Reserve every minimum, then give bounded panes their preferred width in display order.
export function computePaneLayout(panes: readonly PaneSpec[], availablePx: number, remPx: number): Layout | null {
  if (!(availablePx > 0) || !(remPx > 0)) return null;
  let remainingPx = availablePx - panes.reduce((sum, pane) => sum + (pane.minRem ?? 0) * remPx, 0);
  const flexibleCount = panes.filter((pane) => pane.maxRem === undefined).length;
  if (remainingPx < -1 || flexibleCount === 0) return null;
  const layoutPx = availablePx - Math.min(0, remainingPx);
  remainingPx = Math.max(0, remainingPx);
  const boundedPx = new Map<string, number>();
  for (const pane of panes) {
    if (pane.maxRem === undefined) continue;
    const minRem = pane.minRem ?? 0;
    const preferredRem = Math.min(pane.maxRem, Math.max(minRem, pane.defaultRem ?? minRem));
    const extraPx = Math.min(remainingPx, (preferredRem - minRem) * remPx);
    boundedPx.set(pane.id, minRem * remPx + extraPx);
    remainingPx -= extraPx;
  }
  return Object.fromEntries(panes.map((pane) => {
    const widthPx = boundedPx.get(pane.id) ?? (pane.minRem ?? 0) * remPx + remainingPx / flexibleCount;
    return [pane.id, widthPx / layoutPx * 100];
  }));
}

/** Keeps the layout of one group inside the limits of its panes and tells each pane its new width when a drag ends. */
function usePaneGroup() {
  const elementRef = useRef<HTMLDivElement>(null);
  const groupRef = useGroupRef();
  const listenersRef = useRef(new Map<string, CommitListener>());
  const specsRef = useRef(new Map<string, PaneSpec>());
  const settledLayoutRef = useRef<Layout | null>(null);
  const geometryRef = useRef<PaneGeometry | null>(null);

  const registerCommit = useCallback((paneId: string, listener: CommitListener) => {
    listenersRef.current.set(paneId, listener);
    return () => {
      listenersRef.current.delete(paneId);
    };
  }, []);

  const registerSpec = useCallback((spec: PaneSpec) => {
    specsRef.current.set(spec.id, spec);
    return () => {
      if (specsRef.current.get(spec.id) === spec) {
        specsRef.current.delete(spec.id);
      }
    };
  }, []);

  const reconcile = useCallback((layout: Layout) => {
    const group = groupRef.current;
    const availablePx = measureAvailableAxisPx(elementRef.current);
    if (!group || !(availablePx > 0)) return;
    const paneIds = Object.keys(layout);
    const panes = paneIds.flatMap((paneId) => specsRef.current.get(paneId) ?? []);
    if (panes.length === 0 || panes.length !== paneIds.length) return;
    const remPx = readRootRemPx();
    const previous = geometryRef.current;
    if (previous && sameGeometry(previous, panes, availablePx, remPx)) return;
    const target = computePaneLayout(panes, availablePx, remPx);
    if (!target) return;
    geometryRef.current = { panes, availablePx, remPx };
    if (!layoutsClose(layout, target)) group.setLayout(target);
  }, [groupRef]);

  const syncGeometry = useCallback(() => {
    const layout = groupRef.current?.getLayout();
    if (layout) reconcile(layout);
  }, [groupRef, reconcile]);

  useLayoutEffect(syncGeometry);
  useLayoutEffect(() => {
    const element = elementRef.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(syncGeometry);
    observer.observe(element);
    return () => observer.disconnect();
  }, [syncGeometry]);

  const context = useMemo(() => ({ registerCommit, registerSpec }), [registerCommit, registerSpec]);

  const onLayoutChanged = useCallback((layout: Layout, meta: LayoutChangedMeta) => {
    const prev = settledLayoutRef.current;
    settledLayoutRef.current = layout;
    if (!meta.isUserInteraction) return;
    const availablePx = measureAvailableAxisPx(elementRef.current);
    for (const [paneId, listener] of listenersRef.current) {
      const nextPct = layout[paneId];
      if (nextPct === undefined) continue;
      const prevPct = prev?.[paneId];
      if (prevPct !== undefined && Math.abs(nextPct - prevPct) < 1e-6) continue;
      listener(layout, availablePx);
    }
  }, []);

  return { context, elementRef, groupRef, onLayoutChange: reconcile, onLayoutChanged };
}

/** Registers one pane with its group and turns its rem limits into what the library takes. */
function usePane({ id, defaultRem, minRem, maxRem, onCommit }: Omit<PaneProps, "className" | "children">) {
  const ctx = useContext(PaneGroupContext);
  const latestPxRef = useRef<number>(0);

  useLayoutEffect(() => {
    if (!ctx) return;
    return ctx.registerSpec({ id, defaultRem, minRem, maxRem });
  }, [ctx, id, defaultRem, minRem, maxRem]);

  useEffect(() => {
    if (!ctx || !onCommit) return;
    return ctx.registerCommit(id, (layout, availablePx) => {
      const pct = layout[id];
      if (pct === undefined) return;
      const remPx = readRootRemPx();
      const rawPx = availablePx > 0 ? (pct / 100) * availablePx : latestPxRef.current;
      if (!(rawPx > 0)) return;
      let rem = Math.round((rawPx / remPx) * 100) / 100;
      if (minRem !== undefined) rem = Math.max(minRem, rem);
      if (maxRem !== undefined) rem = Math.min(maxRem, rem);
      onCommit(rem);
    });
  }, [ctx, id, maxRem, minRem, onCommit]);

  return {
    defaultSize: defaultRem !== undefined ? `${defaultRem}rem` : undefined,
    minSize: minRem !== undefined ? `${minRem}rem` : undefined,
    maxSize: maxRem !== undefined ? `${maxRem}rem` : undefined,
    resizeBehavior: maxRem !== undefined ? "preserve-pixel-size" as const : "preserve-relative-size" as const,
    onResize: (size: { inPixels: number }) => {
      latestPxRef.current = size.inPixels;
    },
  };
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

/** Target look: columns side by side, with the same width rules as the outgoing desktop. */
export function TargetPaneGroup({ id, children }: Omit<PaneGroupProps, "className">): React.ReactElement {
  const group = usePaneGroup();
  return (
    <PaneGroupContext.Provider value={group.context}>
      <Group id={id} elementRef={group.elementRef} groupRef={group.groupRef} orientation="horizontal" className="t-panes" onLayoutChange={group.onLayoutChange} onLayoutChanged={group.onLayoutChanged}>
        {children}
      </Group>
    </PaneGroupContext.Provider>
  );
}

/** Target look: one column. The caller keeps its width in rem, and it never leaves [minRem, maxRem]. */
export function TargetPane({ surface = "base", children, ...props }: Omit<PaneProps, "className"> & {
  /** side is the color of the left column. */
  surface?: "base" | "side";
}): React.ReactElement {
  const pane = usePane(props);
  return (
    <Panel id={props.id} defaultSize={pane.defaultSize} minSize={pane.minSize} maxSize={pane.maxSize} groupResizeBehavior={pane.resizeBehavior} className="t-pane" data-surface={surface} onResize={pane.onResize}>
      {children}
    </Panel>
  );
}

/** Target look: the hairline between two columns. Drag it, move it with the arrow keys, or double-click it for the default width. */
export function TargetPaneHandle({ label, line = true, onReset }: {
  /** Names the column that it resizes. */
  label: string;
  /** Without a line where the color of the columns already parts them, as beside the left column. */
  line?: boolean;
  onReset: () => void;
}): React.ReactElement {
  return (
    <Separator
      aria-label={label}
      data-line={line || undefined}
      disableDoubleClick
      className="t-pane-handle"
      onDoubleClick={(event) => {
        event.preventDefault();
        onReset();
      }}
    />
  );
}
