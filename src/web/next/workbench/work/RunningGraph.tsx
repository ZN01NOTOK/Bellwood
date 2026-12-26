import { useLayoutEffect, useRef } from "react";
import type { TaskGraph } from "../../../../shared/index.ts";
import { Empty } from "../../../ui/empty.tsx";
import { TargetPanel } from "../../../ui/panel.tsx";
import type { WorkTarget } from "../../../work-visit.ts";
import { GraphPage } from "./GraphPage.tsx";
import type { RunningProps } from "./GraphPage.tsx";
import { StepPage } from "./StepPage.tsx";

/** Takes the place of a page whose subject went away, and the focus when that went with it. */
export function GraphGone({ title, text, visible, onBack, onClose }: Pick<RunningProps, "onBack" | "onClose"> & { title: string; text: string; visible: boolean }) {
  const bodyRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (visible && document.activeElement === document.body) bodyRef.current?.closest("section")?.querySelector<HTMLButtonElement>("button:enabled")?.focus({ preventScroll: true });
  }, [visible]);
  return <TargetPanel title={title} bodyRef={bodyRef} onBack={onBack} onClose={onClose}><Empty>{text}</Empty></TargetPanel>;
}

/** A page of a graph that still runs. Once it has ended, only Done has it. */
export function RunningGraph({ target, graphs, access, workers, deviceName, onOpenCard, onNeedWorkers, onOpenWorker, onBack, onClose }: Omit<RunningProps, "graph"> & {
  target: Extract<WorkTarget, { view: "running" | "step" }>;
  graphs: readonly TaskGraph[];
}) {
  const graph = graphs.find(({ id, status }) => id === target.graphId && status === "active");
  if (!graph) return <GraphGone title={target.title} text="This task graph has ended" visible={access.visible} onBack={onBack} onClose={onClose} />;
  if (target.view === "running") {
    return (
      <GraphPage access={access} graph={graph} workers={workers} deviceName={deviceName} onOpenCard={onOpenCard}
        onNeedWorkers={onNeedWorkers} onOpenWorker={onOpenWorker} onBack={onBack} onClose={onClose} />
    );
  }
  const node = graph.nodes.find(({ key }) => key === target.nodeKey);
  if (!node) return <GraphGone title={graph.title} text="This step is gone" visible={access.visible} onBack={onBack} onClose={onClose} />;
  return (
    <StepPage access={access} graph={graph} node={node} workers={workers} deviceName={deviceName} onOpenCard={onOpenCard}
      onNeedWorkers={onNeedWorkers} onOpenWorker={onOpenWorker} onBack={onBack} onClose={onClose} />
  );
}
