import { useEffect, useState } from "react";
import type { HistoryItem } from "../../../../shared/task-groups.ts";
import { onReadScopeRemoved, scopeCovers } from "../../../data-view.ts";
import { useClient } from "../../../device-scope.tsx";
import { LOCAL_DEVICE } from "../../../devices.ts";
import type { WorkerEntry } from "../../../selectors.ts";
import { Empty } from "../../../ui/empty.tsx";
import { TargetPanel } from "../../../ui/panel.tsx";
import { GroupTitle, Row } from "../../../ui/row.tsx";
import type { NeedWorkersFn } from "../../../usePendingWorkerNavigation.ts";
import { useWorkPlace } from "../../../useWorkAnchor.ts";
import { completedGraphToTaskGraph } from "../../../work-panel-model.ts";
import type { WorkAccess } from "../../../work-visit.ts";
import { currentWorkerOf, useStepWorkers } from "./graph-steps.ts";

export function GraphHistory({ access, item, workers, onNeedWorkers, onOpenWorker, onBack, onClose }: {
  access: WorkAccess;
  item: Extract<HistoryItem, { kind: "graph" }>;
  workers: readonly WorkerEntry[];
  onNeedWorkers?: NeedWorkersFn | undefined;
  onOpenWorker: (id: number) => void;
  onBack: (() => void) | undefined;
  onClose: () => void;
}) {
  const device = useClient().device ?? LOCAL_DEVICE;
  const [removed, setRemoved] = useState(false);
  const { pmId } = access;
  useEffect(() => onReadScopeRemoved((scope) => {
    if (scopeCovers(scope, { device, pmId })) setRemoved(true);
  }), [device, pmId]);
  const { nodes } = completedGraphToTaskGraph(item);
  const { bodyRef, rowRef } = useWorkPlace(access, true);
  const { openerOf } = useStepWorkers({
    ids: nodes.flatMap((node) => currentWorkerOf(node) ?? []), workers, onOpenWorker,
    lookup: access.online && !removed ? onNeedWorkers : undefined, scopeKey: removed ? undefined : access.pageId,
  });
  if (removed) return <TargetPanel title="Work" hideHeading onClose={onClose}><Empty>Work isn’t available</Empty></TargetPanel>;
  return (
    <TargetPanel title={item.title} bodyRef={bodyRef} onBack={onBack} onClose={onClose}>
      <GroupTitle flush name="Steps" end={String(nodes.length)} />
      <ul>
        {nodes.map((node) => {
          const id = currentWorkerOf(node);
          const state = node.skipped ? "skipped" : node.status === "cancelled" ? "cancelled" : "done";
          const end = state === "skipped" ? "Skipped" : state === "cancelled" ? "Cancelled" : undefined;
          return (
            <li key={node.key} ref={rowRef(`step:${node.key}`)}>
              <Row name={id === undefined ? node.title : `#${id} ${node.title}`} state={state} end={end} onClick={openerOf(id)} />
            </li>
          );
        })}
      </ul>
    </TargetPanel>
  );
}
