import { useEffect, useMemo, useState } from "react";
import type { HistoryItem } from "../../../../shared/task-groups.ts";
import { onReadScopeRemoved, scopeCovers } from "../../../data-view.ts";
import { useClient } from "../../../device-scope.tsx";
import { LOCAL_DEVICE } from "../../../devices.ts";
import { workersByWorkerId } from "../../../selectors.ts";
import type { WorkerEntry } from "../../../selectors.ts";
import { Empty } from "../../../ui/empty.tsx";
import { TargetPanel } from "../../../ui/panel.tsx";
import { GroupTitle, Row } from "../../../ui/row.tsx";
import { usePendingWorkerNavigation } from "../../../usePendingWorkerNavigation.ts";
import type { NeedWorkersFn } from "../../../usePendingWorkerNavigation.ts";
import { useWorkPlace } from "../../../useWorkAnchor.ts";
import { completedGraphToTaskGraph } from "../../../work-panel-model.ts";
import type { WorkAccess } from "../../../work-visit.ts";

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
  const workerByKey = useMemo(() => workersByWorkerId(workers), [workers]);
  const lookup = access.online && !removed ? onNeedWorkers : undefined;
  const { requestWorker } = usePendingWorkerNavigation({ workerByKey, onOpenWorker, onNeedWorkers: lookup, scopeKey: removed ? undefined : access.pageId });
  useEffect(() => {
    const missing = nodes.flatMap((node) => node.workerIds.slice(-1)).filter((id) => !workerByKey.has(id));
    if (missing.length && lookup) void lookup(missing);
  }, [lookup, nodes, workerByKey]);
  if (removed) return <TargetPanel title="Work" onClose={onClose}><Empty>Work isn’t available</Empty></TargetPanel>;
  return (
    <TargetPanel title={item.title} bodyRef={bodyRef} onBack={onBack} onClose={onClose}>
      <GroupTitle flush name="Steps" end={String(nodes.length)} />
      <ul>
        {nodes.map((node) => {
          const id = node.workerIds.at(-1);
          const end = node.skipped ? "Skipped" : node.status === "cancelled" ? "Cancelled" : undefined;
          const open = id !== undefined && (workerByKey.has(id) || lookup) ? () => requestWorker(id) : undefined;
          return (
            <li key={node.key} ref={rowRef(`step:${node.key}`)}>
              <Row name={id === undefined ? node.title : `#${id} ${node.title}`} state={end ? undefined : "done"} end={end} onClick={open} />
            </li>
          );
        })}
      </ul>
    </TargetPanel>
  );
}
