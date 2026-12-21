import { useWorkAccess } from "../work-visit.ts";
import { activityFact, groupSummary } from "../worker-facts.ts";
import { memo, useState } from "react";
import type * as React from "react";
import type { ConversationId, TaskGraph, TaskGraphId, TaskNodeKey, WorkerId } from "../../shared/index.ts";
import { cleanWorkerTitle } from "../format.ts";
import { cn } from "../lib/utils.ts";
import type { WorkerEntry } from "../selectors.ts";
import { ChevronDown, ChevronRight } from "../ui/icons.ts";
import { PanelRow } from "../ui/panel.tsx";
import type { DecisionItem, GraphWorkItem, GroupWorkItem } from "../work-overview-model.ts";
import { WORK_STATUS_META, type WorkStatus } from "../work-status.ts";
import { GraphMenu, StepUserActionCard } from "./GraphActions.tsx";
import { GraphBody, type OpenStepCard } from "./GraphCard.tsx";
import { desktopWorkMark, workStatusData, WorkStatusIcon } from "./WorkStatusIcon.tsx";

function RowText({ title, sub, fullTitle }: { title: string; sub?: React.ReactNode; fullTitle?: string }) {
  return (
    <>
      <span className="work-item-title min-w-0 truncate" title={fullTitle ?? title}>{title}</span>
      {sub !== undefined && sub !== null && <span className="work-item-sub type-meta min-w-0 truncate">{sub}</span>}
    </>
  );
}

function StatusLead({ status, worker }: { status: WorkStatus | null; worker?: WorkerEntry }) {
  return (
    <span className="work-item-lead">
      {status && desktopWorkMark(status) && <WorkStatusIcon status={status} workerId={worker?.workerId}
        tone={worker ? "overview-worker" : "mineral"} statusSource="row" />}
    </span>
  );
}

export const DecisionRow = memo(function DecisionRow({
  item,
  graph,
  open,
  onActivate,
}: {
  item: DecisionItem;
  /** The graph of an inline-answered step; undefined for chat cards. */
  graph: TaskGraph | undefined;
  open: boolean;
  onActivate: (item: DecisionItem) => void;
}) {
  const node = item.target.kind === "step" ? graph?.nodes.find((n) => n.key === (item.target as { nodeKey: TaskNodeKey }).nodeKey) : undefined;
  const inline = item.target.kind === "step";
  return (
    <li className="work-item" data-decision-key={item.key}>
      <PanelRow
        density={item.context === null ? "standard" : "comfortable"}
        bleed="none"
        className="work-item-row"
        aria-label={`${item.title}, waiting on you`}
        {...(inline ? { "aria-expanded": open } : {})}
        onClick={() => onActivate(item)}
      >
        <StatusLead status="waiting" />
        <RowText title={item.title} sub={item.context} />
        {inline
          ? <ChevronDown className={cn("work-row-chevron size-4 shrink-0 transition-transform motion-reduce:transition-none", open && "rotate-180")} aria-hidden="true" />
          : <ChevronRight className="work-row-chevron size-4 shrink-0" aria-hidden="true" />}
      </PanelRow>
      {open && graph !== undefined && node !== undefined && (
        <div className="work-item-detail">
          <StepUserActionCard graph={graph} node={node} />
        </div>
      )}
    </li>
  );
});

export const WorkerRow = memo(function WorkerRow({
  worker,
  nested = false,
  onOpenWorker,
}: {
  worker: WorkerEntry;
  nested?: boolean;
  onOpenWorker: (id: ConversationId) => void;
}) {
  const title = cleanWorkerTitle(worker.title);
  const { status, label, activityUnknown } = activityFact(worker);
  return (
    <li
      className="work-item"
      data-work-row={"worker:" + worker.workerId}
      data-nested={nested || undefined}
      data-worker-id={worker.workerId != null ? String(worker.workerId) : undefined}
      data-worker-status-source={worker.workerId != null ? "row" : undefined}
    >
      <PanelRow
        density="standard"
        bleed="none"
        className="work-item-row"
        aria-label={`${title}, ${activityUnknown || status === "waiting_pm" ? label : WORK_STATUS_META[status].ariaLabel}`}
        title={worker.title}
        onClick={() => onOpenWorker(worker.conversationId)}
      >
        <StatusLead status={activityUnknown ? null : status} worker={worker} />
        <span className="work-item-title min-w-0 flex-1 truncate text-left" title={worker.title}>{title}</span>
        {(activityUnknown || status !== "running") && <span className="work-item-meta type-meta shrink-0"
          {...(!desktopWorkMark(status) && workStatusData(status, worker.workerId, "row"))}>{label}</span>}
        <ChevronRight className="work-row-chevron size-4 shrink-0" aria-hidden="true" />
      </PanelRow>
    </li>
  );
});

export const GroupRow = memo(function GroupRow({
  item,
  onOpenWorker,
}: {
  item: GroupWorkItem;
  onOpenWorker: (id: ConversationId) => void;
}) {
  const access = useWorkAccess();
  const [open, setOpen] = useState(() => access?.visit.anchor?.openGroup === item.key);
  const Chevron = open ? ChevronDown : ChevronRight;
  const groupId = item.groupId;
  const enter = groupId && access ? () => access.open({ view: "group", groupId }) : undefined;
  const summary = groupSummary(item.workers);
  const name = enter ? `${item.name} G${groupId}` : `${item.name}, ${item.workers.length} Workers`;
  const toggle = (
    <PanelRow density="comfortable" bleed="none" className="work-item-row" title={item.name} data-control="disclosure"
      aria-expanded={open} aria-label={name + ", " + summary.join(", ")} onClick={() => setOpen(v => !v)}>
      <span className="work-item-lead"><Chevron className="size-4" strokeWidth={1.7} /></span>
      <RowText title={item.name} sub={<span className="work-group-summary">{summary.map(s => <span key={s}>{s}</span>)}</span>} />
    </PanelRow>
  );
  return (
    <li className="work-item" data-group={enter ? undefined : item.name} data-work-row={enter ? "group:" + groupId : undefined}
      data-open-group={open ? item.key : undefined}>
      {enter ? <div className="work-group-split">
        {toggle}
        <PanelRow bleed="none" data-control="details" title="View group details" aria-label={"View group details for " + name} onClick={enter}>
          <span className="work-item-meta type-meta shrink-0 tabular-nums">G{groupId}</span>
          <ChevronRight className="work-row-chevron size-4 shrink-0" aria-hidden="true" />
        </PanelRow>
      </div> : toggle}
      {open && (
        <ul aria-label={`${item.name} Workers`}>
          {item.workers.map((worker) => (
            <WorkerRow key={worker.conversationId} worker={worker} nested onOpenWorker={onOpenWorker} />
          ))}
        </ul>
      )}
    </li>
  );
});

export const GraphRow = memo(function GraphRow({
  item,
  readOnly,
  workerByKey,
  openCard,
  onActivateStep,
  onOpenWorkerById,
  onSkipStep,
  skipDisabled,
}: {
  item: GraphWorkItem;
  readOnly: boolean;
  workerByKey: ReadonlyMap<WorkerId, WorkerEntry>;
  openCard: OpenStepCard | null;
  onActivateStep: (graph: TaskGraph, key: TaskNodeKey) => void;
  onOpenWorkerById: (workerId: WorkerId) => void;
  onSkipStep?: ((graphId: TaskGraphId, key: TaskNodeKey) => void) | undefined;
  skipDisabled: boolean;
}) {
  const [open, setOpen] = useState(false);
  const { graph, focus } = item;
  const sub = focus === null ? WORK_STATUS_META[item.status].detailLabel : (
    <>
      <span {...(!desktopWorkMark(item.status) && workStatusData(item.status))}>
        {focus.label === WORK_STATUS_META.waiting_pm.detailLabel ? "Waiting for PM" : focus.label}
      </span>
      {focus.title !== "" && <span className="work-item-sub-step">{focus.title}</span>}
    </>
  );
  return (
    <li className="work-item" data-graph-id={String(graph.id)}>
      <div className="work-item-split">
        <PanelRow
          density="comfortable"
          bleed="none"
          className="work-item-row min-w-0 flex-1"
          aria-expanded={open}
          aria-label={`${graph.title}, ${item.progress} steps, ${WORK_STATUS_META[item.status].ariaLabel}`}
          onClick={() => setOpen((v) => !v)}
        >
          <StatusLead status={item.status} />
          <RowText title={graph.title} sub={sub} />
          <span className="work-item-meta type-meta shrink-0 tabular-nums">{item.progress}</span>
          <ChevronDown className={cn("work-row-chevron size-4 shrink-0 transition-transform motion-reduce:transition-none", open && "rotate-180")} aria-hidden="true" />
        </PanelRow>
        {graph.status === "active" && !readOnly && <GraphMenu graph={graph} />}
      </div>
      {open && (
        <section aria-label={graph.title} className="work-item-detail work-graph-item">
          <GraphBody
            desktop
            graph={graph}
            workerByKey={workerByKey}
            openCardKey={openCard?.graphId === graph.id ? openCard.key : null}
            onActivateStep={onActivateStep}
            onOpenWorkerById={onOpenWorkerById}
            {...(onSkipStep !== undefined ? { onSkipStep } : {})}
            skipDisabled={skipDisabled}
          />
        </section>
      )}
    </li>
  );
});
