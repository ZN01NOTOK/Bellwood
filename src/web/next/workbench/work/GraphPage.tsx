import type { TaskGraph } from "../../../../shared/index.ts";
import { MINUTE_TICK_MS } from "../../../limits.ts";
import type { WorkerEntry } from "../../../selectors.ts";
import { formatDuration } from "../../../step-labels.ts";
import { TargetIconButton } from "../../../ui/button.tsx";
import { Empty } from "../../../ui/empty.tsx";
import { Menu, MenuItem } from "../../../ui/menu.tsx";
import { TargetPanel } from "../../../ui/panel.tsx";
import { GroupTitle, Row } from "../../../ui/row.tsx";
import { MoreHorizontal } from "../../../ui/target-icons.ts";
import type { NeedWorkersFn } from "../../../usePendingWorkerNavigation.ts";
import { useNow } from "../../../useNow.ts";
import { useWorkPlace } from "../../../useWorkAnchor.ts";
import { graphDeliveryOf, graphProgressOf, nodeWorkStatusOf, triggerWaitLabel } from "../../../work-status.ts";
import type { WorkAccess } from "../../../work-visit.ts";
import { currentWorkerOf, stepsOf, useStepWorkers } from "./graph-steps.ts";
import { CancelGraph } from "./GraphQuestions.tsx";
import { useNeedsYou } from "./needs-you.ts";
import type { OpenCard } from "./needs-you.ts";
import { StepRow } from "./StepRow.tsx";
import { useGraphCancel } from "./use-graph-change.ts";

export interface RunningProps {
  access: WorkAccess;
  graph: TaskGraph;
  workers: readonly WorkerEntry[];
  deviceName: string;
  onOpenCard?: OpenCard | undefined;
  onNeedWorkers?: NeedWorkersFn | undefined;
  onOpenWorker: (conversationId: number) => void;
  onBack: (() => void) | undefined;
  onClose: () => void;
}

/** What the graph as a whole waits for: its delivery, or the trigger that the PM left it to. */
export function GraphWait({ graph }: { graph: TaskGraph }) {
  const now = useNow(MINUTE_TICK_MS);
  const trigger = graph.deliveryTrigger;
  const { status, row } = graphDeliveryOf(graph, trigger ?? null);
  const waits = trigger !== undefined && graph.nodes.some((node) => nodeWorkStatusOf(node, graph.status) === "waiting_pm");
  if (status === null && !waits) return null;
  const spent = row && Math.max(0, now - row.since);
  return (
    <section aria-label={status === null ? "Waiting" : "Delivery"}>
      <GroupTitle name={status === null ? "Waiting" : "Delivery"} />
      <Row name={trigger ? triggerWaitLabel(trigger) : "Waiting for the PM"} state="waiting"
        end={spent === null ? undefined : spent < MINUTE_TICK_MS ? "<1m" : formatDuration(Math.floor(spent / MINUTE_TICK_MS) * MINUTE_TICK_MS)} />
    </section>
  );
}

/** A graph that still runs: how far it has come and every step, with the way to its Workers. */
export function GraphPage({ access, graph, workers, deviceName, onOpenCard, onNeedWorkers, onOpenWorker, onBack, onClose }: RunningProps) {
  const { online } = access;
  const steps = stepsOf(graph);
  const needs = useNeedsYou(access.pmId, online ? onOpenCard : undefined);
  const { openerOf } = useStepWorkers({
    ids: steps.flatMap((node) => currentWorkerOf(node) ?? []), workers, onOpenWorker, scopeKey: access.pageId, lookup: online ? onNeedWorkers : undefined,
  });
  const cancel = useGraphCancel(graph, online, deviceName);
  const { bodyRef, rowRef } = useWorkPlace(access, true, undefined, { order: steps.map(({ key }) => key).join() });
  if (needs.denied) return <TargetPanel title="Work" hideHeading onClose={onClose}><Empty>Work isn’t available</Empty></TargetPanel>;
  const { done, total } = graphProgressOf(graph);
  return (
    <>
      <TargetPanel title={graph.title} bodyRef={bodyRef} onBack={onBack} onClose={onClose} actions={cancel.offered && (
        <Menu align="end" trigger={<TargetIconButton ref={cancel.trigger} aria-label="More"><MoreHorizontal /></TargetIconButton>}>
          <MenuItem name="Cancel graph…" onSelect={cancel.ask} />
        </Menu>
      )}>
        <section aria-label="Steps">
          <GroupTitle flush name="Steps" end={`${done}/${total}`} />
          <ul>
            {steps.map((node) => (
              <StepRow key={node.key} graph={graph} node={node} online={online} deviceName={deviceName} markRow={rowRef(`step:${node.key}`)}
                onOpen={needs.lineOf(node)?.open ?? openerOf(currentWorkerOf(node))}
                onDetails={() => access.open({ view: "step", graphId: graph.id, title: graph.title, nodeKey: node.key })} />
            ))}
          </ul>
        </section>
        <GraphWait graph={graph} />
      </TargetPanel>
      <CancelGraph graph={graph} question={cancel.question} />
    </>
  );
}
