import { StatusShimmer } from "./StatusShimmer.tsx";
import { defaultRangeExtractor, observeElementRect, useVirtualizer, type Range } from "@tanstack/react-virtual";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type * as React from "react";
import type { CompletedWorkItem, ConversationId, TaskGraph, TaskNodeKey, WorkerId } from "../../shared/index.ts";
import { cleanWorkerTitle, errorLine, errorText, errorTitle } from "../format.ts";
import { completedFlowOf } from "../graph-flow.ts";
import { MINUTE_TICK_MS } from "../limits.ts";
import { cn } from "../lib/utils.ts";
import { useMobileShell } from "../shell-layout.ts";
import { workersByWorkerId, type WorkerEntry } from "../selectors.ts";
import { Button } from "../ui/button.tsx";
import { ChevronDown, ChevronRight, WorkGroupIcon } from "../ui/icons.ts";
import { PanelBody, PanelState } from "../ui/panel.tsx";
import type { CompletedWorkQuery } from "../useCompletedWork.ts";
import { useNow } from "../useNow.ts";
import { usePendingWorkerNavigation, type NeedWorkersFn } from "../usePendingWorkerNavigation.ts";
import { completedDayLabel, completedGraphToTaskGraph, completedKeyOf, prLabelOf, type CompletedDay } from "../work-panel-model.ts";
import { completedEntriesOf } from "../work-overview-model.ts";
import { completedWorkStatusOf, WORK_STATUS_META } from "../work-status.ts";
import { useStatusWordShown } from "../ui/status-glyphs.tsx";
import { resolveBoundWorker } from "./GateDecisionCard.tsx";
import { GraphCanvas } from "./GraphCanvas.tsx";
import { GraphStepRow } from "./GraphStepRow.tsx";
import { glyphlessStatusData, workStatusData, WorkStatusIcon } from "./WorkStatusIcon.tsx";

const EMPTY_WORKERS: readonly WorkerEntry[] = [];

export interface CompletedTabProps {
  query: CompletedWorkQuery;
  workers?: readonly WorkerEntry[];
  onOpenWorker: (id: ConversationId) => void;
  onOpenGraphWorker?: (id: ConversationId) => void;
  onNeedWorkers?: NeedWorkersFn;
  routeKey?: string;
}

type FlatRow =
  | { kind: "day"; key: string; day: CompletedDay; isFirst: boolean }
  | { kind: "item"; key: string; item: CompletedWorkItem; isExpanded: boolean; nested?: boolean }
  | { kind: "group"; key: string; name: string; items: readonly CompletedWorkItem[]; finishedAt: number; isExpanded: boolean }
  | { kind: "footer-error"; key: string }
  | { kind: "footer-loading"; key: string };

const OVERSCAN_ROWS = 8;
const LOAD_MORE_THRESHOLD_ROWS = 4;
const LOAD_MORE_SCROLL_PX = 160;
const UNSIZED_VIEWPORT_ROWS = 200;

const pad2 = (n: number) => String(n).padStart(2, "0");

export function DayLabel({ dayStart }: { dayStart: number }) {
  return completedDayLabel(dayStart, useNow(MINUTE_TICK_MS));
}

/** Clock time today; otherwise the day, since Recent mixes days without day headers. */
export function FinishedLabel({ finishedAt }: { finishedAt: number }) {
  const now = useNow(MINUTE_TICK_MS);
  const day = new Date(finishedAt);
  const dayStart = new Date(day.getFullYear(), day.getMonth(), day.getDate()).getTime();
  const label = completedDayLabel(dayStart, now);
  return label === "Today" ? formatClockTime(finishedAt) : label;
}

export function formatClockTime(ms: number): string {
  const d = new Date(ms);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function headRange(count: number): number[] {
  const len = Math.min(count, UNSIZED_VIEWPORT_ROWS);
  return Array.from({ length: len }, (_, i) => i);
}

function estimateRowHeight(row: FlatRow): number {
  if (row.kind === "day") return row.isFirst ? 40 : 48;
  if (row.kind === "footer-error" || row.kind === "footer-loading" || row.kind === "group") return row.kind === "group" ? 36 : 40;
  if (row.item.kind === "graph" && row.isExpanded) {
    return 36 + 88;
  }
  return 36;
}

export const CompletedItemRow = memo(function CompletedItemRow({
  item,
  desktop,
  isExpanded,
  workerByKey,
  onToggleGraph,
  onOpenWorker,
  onActivateStep,
  nested = false,
}: {
  item: CompletedWorkItem;
  desktop: boolean;
  isExpanded: boolean;
  workerByKey: ReadonlyMap<WorkerId, WorkerEntry>;
  onToggleGraph: (key: string) => void;
  onOpenWorker: (id: ConversationId) => void;
  onActivateStep: (graph: TaskGraph, stepKey: TaskNodeKey) => void;
  /** Indents a member row under its group. */
  nested?: boolean;
}) {
  const key = completedKeyOf(item);
  const status = completedWorkStatusOf(item);
  const cancelled = status === "cancelled";
  const closedChat = desktop && item.kind === "worker" && item.workerKind === "side_chat";
  // Legacy Worker outcomes omit the review verdict, even for a failed review reported as done.
  const reported = desktop && item.kind === "worker" && !closedChat && !cancelled;
  const wordShown = useStatusWordShown();
  const statusText = closedChat ? "Side chat ended" : reported ? "Reported done" : desktop && cancelled ? "Cancelled" : null;
  const displayTitle = item.kind === "worker" ? cleanWorkerTitle(item.title) : item.title;
  const title = <span className={cn(statusText ? "type-work-title" : "type-row", "min-w-0 flex-1 truncate text-left",
    cancelled ? "work-completed-title-cancelled" : "work-completed-title")} title={item.title}>{displayTitle}</span>;
  const prLabel = prLabelOf(item.prUrl);
  const expandedFlow = useMemo(
    () => (item.kind === "graph" && isExpanded ? completedFlowOf(item) : null),
    [item, isExpanded],
  );
  const expandedGraph = useMemo(
    () => (item.kind === "graph" ? completedGraphToTaskGraph(item) : null),
    [item],
  );

  const handleActivate = () => {
    if (item.kind === "graph") onToggleGraph(key);
    else onOpenWorker(item.conversationId);
  };

  const handleSelectStep = useCallback(
    (stepKey: TaskNodeKey) => {
      if (expandedGraph !== null) onActivateStep(expandedGraph, stepKey);
    },
    [expandedGraph, onActivateStep],
  );

  const single = desktop && expandedFlow?.steps.length === 1 ? expandedFlow.steps[0] : undefined;
  const rowWorkerId = item.kind === "worker" ? item.workerId : null;
  return (
    <div>
      <div
        data-completed-key={key}
        data-worker-id={rowWorkerId != null ? String(rowWorkerId) : undefined}
        data-worker-status-source={rowWorkerId != null ? "completed-row" : undefined}
        data-cancelled={cancelled || undefined}
        data-expanded={isExpanded || undefined}
        data-nested={nested || undefined}
        className={cn("work-completed-row pointer-coarse:min-h-11", statusText ? "min-h-10" : "h-8")}
        onClick={(event) => {
          if ((event.target as Element).closest("a, button") !== null) return;
          handleActivate();
        }}
      >
        <button
          type="button"
          aria-expanded={item.kind === "graph" ? isExpanded : undefined}
          aria-label={`${displayTitle}, ${closedChat ? "side chat ended" : status}`}
          aria-description={reported ? "Reported outcome only" : undefined}
          title={item.title}
          onClick={handleActivate}
          className="work-completed-trigger"
        >
          {!statusText && <WorkStatusIcon status={status} workerId={rowWorkerId} statusSource="completed-row" />}
          {statusText ? <span className="work-record-text ml-6 flex min-w-0 flex-1 flex-col text-left">
            {title}
            <span className="type-work-meta text-muted-foreground" {...(!closedChat && workStatusData(status, rowWorkerId, "completed-row"))}>{statusText}</span>
          </span> : <>{title}{wordShown(status) && <span className="type-meta shrink-0 text-muted-foreground" {...glyphlessStatusData(status, rowWorkerId, "completed-row")}>{WORK_STATUS_META[status].detailLabel}</span>}</>}
        </button>
        {prLabel !== null && item.prUrl !== null && (
          <a
            href={item.prUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="work-completed-pr type-meta shrink-0 tabular-nums"
          >
            {prLabel}
          </a>
        )}
        {!desktop && (
          <time dateTime={new Date(item.finishedAt).toISOString()} className="work-completed-time type-meta shrink-0 tabular-nums">
            {formatClockTime(item.finishedAt)}
          </time>
        )}
        {item.kind === "graph" ? (
          <ChevronDown
            data-completed-disclosure
            className={cn("work-row-chevron size-4 shrink-0 transition-transform motion-reduce:transition-none", isExpanded && "rotate-180")}
            aria-hidden="true"
          />
        ) : (
          <ChevronRight className="work-row-chevron size-4 shrink-0" aria-hidden="true" />
        )}
      </div>
      {expandedFlow !== null && expandedGraph !== null && (
        <div className="work-completed-exp">
          {single !== undefined ? (
            <GraphStepRow
              key={single.key}
              summary={{ title: single.title }} step={single} node={expandedGraph.nodes[0]!}
              graphStatus={expandedGraph.status} workerByKey={workerByKey}
              triggerWait={null} onActivateStep={handleSelectStep} skipDisabled={false}
            />
          ) : (
            <GraphCanvas
              desktop={desktop}
              flow={expandedFlow}
              graph={expandedGraph}
              workerByKey={workerByKey}
              onSelectStep={handleSelectStep}
            />
          )}
        </div>
      )}
    </div>
  );
});

export const CompletedGroupRow = memo(function CompletedGroupRow({
  desktop,
  partial,
  groupKey,
  name,
  items,
  finishedAt,
  isExpanded,
  onToggle,
  dayTime = false,
}: {
  desktop: boolean;
  partial: boolean;
  groupKey: string;
  name: string;
  items: readonly CompletedWorkItem[];
  finishedAt: number;
  isExpanded: boolean;
  onToggle: (key: string) => void;
  dayTime?: boolean;
}) {
  const cancelled = items.every((item) => item.outcome === "cancelled");
  const count = `${items.length} Workers${desktop && partial ? " shown" : ""}`;
  const label = `${name}, ${count}`;
  return (
    <div data-completed-key={groupKey} data-expanded={isExpanded || undefined} className="work-completed-row h-8 pointer-coarse:min-h-11"
      onClick={(event) => {
        if ((event.target as Element).closest("a, button") !== null) return;
        onToggle(groupKey);
      }}
    >
      <button type="button" aria-expanded={isExpanded} aria-label={label} title={name} onClick={() => onToggle(groupKey)} className="work-completed-trigger">
        {desktop ? <WorkGroupIcon /> : <WorkStatusIcon status={cancelled ? "cancelled" : "done"} statusSource="completed-row" />}
        <span className={cn("type-row min-w-0 flex-1 truncate text-left", cancelled ? "work-completed-title-cancelled" : "work-completed-title")} title={name}>
          {name}
        </span>
      </button>
      <span className="work-completed-time type-meta shrink-0 tabular-nums">{count}</span>
      <time dateTime={new Date(finishedAt).toISOString()} className="work-completed-time type-meta shrink-0 tabular-nums">
        {dayTime ? <FinishedLabel finishedAt={finishedAt} /> : formatClockTime(finishedAt)}
      </time>
      <ChevronDown
        data-completed-disclosure
        className={cn("work-row-chevron size-4 shrink-0 transition-transform motion-reduce:transition-none", isExpanded && "rotate-180")}
        aria-hidden="true"
      />
    </div>
  );
});

export const CompletedTab = memo(function CompletedTab({
  query,
  workers = EMPTY_WORKERS,
  onOpenWorker,
  onOpenGraphWorker,
  onNeedWorkers,
  routeKey,
}: CompletedTabProps): React.ReactElement {
  const desktop = !useMobileShell();
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [expandedKeys, setExpandedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [unsized, setUnsized] = useState(false);
  const workerByKey = useMemo(() => workersByWorkerId(workers), [workers]);
  const openGraphWorker = onOpenGraphWorker ?? onOpenWorker;
  const { requestWorker, cancelPending } = usePendingWorkerNavigation({
    workerByKey,
    onOpenWorker: openGraphWorker,
    onNeedWorkers,
    scopeKey: routeKey,
  });

  useEffect(() => {
    if (onNeedWorkers === undefined || expandedKeys.size === 0) return;
    const missing = new Set<WorkerId>();
    for (const day of query.days) {
      for (const item of day.items) {
        if (item.kind !== "graph" || !expandedKeys.has(completedKeyOf(item))) continue;
        for (const step of item.steps) {
          for (const wid of step.workerIds ?? []) {
            if (!workerByKey.has(wid)) missing.add(wid);
          }
        }
      }
    }
    if (missing.size > 0) void onNeedWorkers([...missing]);
  }, [query.days, expandedKeys, workerByKey, onNeedWorkers]);

  const handleActivateStep = useCallback(
    (graph: TaskGraph, stepKey: TaskNodeKey) => {
      const node = graph.nodes.find((n) => n.key === stepKey);
      if (node === undefined) return;
      const bound = resolveBoundWorker(node, workerByKey);
      if (bound.workerId !== null && requestWorker(bound.workerId)) {
        return;
      }
      cancelPending();
    },
    [workerByKey, requestWorker, cancelPending],
  );

  const toggleGraph = useCallback((key: string) => {
    setExpandedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  const rows = useMemo<FlatRow[]>(() => {
    const list: FlatRow[] = [];
    query.days.forEach((day, dayIndex) => {
      list.push({ kind: "day", key: `day:${day.dayStart}`, day, isFirst: dayIndex === 0 });
      for (const entry of completedEntriesOf(day.items)) {
        if (entry.kind === "item") {
          const key = completedKeyOf(entry.item);
          list.push({ kind: "item", key, item: entry.item, isExpanded: entry.item.kind === "graph" && expandedKeys.has(key) });
          continue;
        }
        const key = `day:${day.dayStart}:${entry.key}`;
        const isExpanded = expandedKeys.has(key);
        list.push({ kind: "group", key, name: entry.name, items: entry.items, finishedAt: entry.finishedAt, isExpanded });
        if (!isExpanded) continue;
        for (const item of entry.items) {
          list.push({ kind: "item", key: completedKeyOf(item), item, isExpanded: false, nested: true });
        }
      }
    });
    if (query.error !== null && query.days.length > 0) {
      list.push({ kind: "footer-error", key: "footer:error" });
    } else if (query.loadingMore) {
      list.push({ kind: "footer-loading", key: "footer:loading" });
    }
    return list;
  }, [query.days, query.error, query.loadingMore, expandedKeys]);

  const getItemKey = useCallback((index: number) => rows[index]!.key, [rows]);
  const estimateSize = useCallback((index: number) => estimateRowHeight(rows[index]!), [rows]);
  const rangeExtractor = useCallback(
    (range: Range) => (unsized ? headRange(range.count) : defaultRangeExtractor(range)),
    [unsized],
  );
  const observeRect = useCallback<typeof observeElementRect>(
    (instance, cb) =>
      observeElementRect(instance, (rect) => {
        setUnsized(rect.height === 0);
        cb(rect.height === 0 ? { width: rect.width, height: 1 } : rect);
      }),
    [],
  );

  const virtualizer = useVirtualizer<HTMLDivElement, Element>({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize,
    getItemKey,
    overscan: OVERSCAN_ROWS,
    initialRect: { width: 640, height: typeof window === "undefined" ? 0 : window.innerHeight },
    observeElementRect: observeRect,
    rangeExtractor,
  });

  const virtualItems = virtualizer.getVirtualItems();
  const lastVisibleIndex = virtualItems.at(-1)?.index ?? -1;

  useEffect(() => {
    if (
      query.status === "ready" &&
      query.hasMore &&
      !query.loadingMore &&
      query.error === null &&
      rows.length > 0 &&
      lastVisibleIndex >= rows.length - LOAD_MORE_THRESHOLD_ROWS
    ) {
      query.loadMore();
    }
  }, [query, rows.length, lastVisibleIndex]);

  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (el === null || !query.hasMore || query.loadingMore || query.error !== null) return;
    if (el.scrollHeight - el.scrollTop - el.clientHeight <= LOAD_MORE_SCROLL_PX) {
      query.loadMore();
    }
  }, [query]);

  if (query.status === "loading") {
    return <PanelState variant="loading" />;
  }

  if (query.status === "error") {
    const info = errorText(query.error);
    return <PanelState variant="error" message={errorLine(info)} title={errorTitle(info)} onRetry={query.retry} />;
  }

  if (query.days.length === 0) {
    return <PanelState variant="empty" message="Nothing completed yet" />;
  }

  const nextErrorInfo = query.error !== null ? errorText(query.error) : null;

  return (
    <PanelBody mode="virtual" className={desktop ? "work-list" : undefined} ref={scrollRef} onScroll={handleScroll}>
      <div className="relative w-full" style={{ height: virtualizer.getTotalSize() }}>
        {virtualItems.map((virtualRow) => {
          const row = rows[virtualRow.index]!;
          return (
            <div
              key={virtualRow.key}
              data-index={virtualRow.index}
              ref={virtualizer.measureElement}
              className="absolute top-0 left-0 w-full"
              style={{ transform: `translateY(${virtualRow.start}px)` }}
            >
              {row.kind === "day" && (
                <div className={cn("work-day-header", !row.isFirst && "work-day-header-divider")}>
                  <span><DayLabel dayStart={row.day.dayStart} /></span>
                  <span className="tabular-nums">{row.day.items.length}</span>
                </div>
              )}
              {row.kind === "group" && (
                <CompletedGroupRow desktop={desktop} partial={query.hasMore} groupKey={row.key} name={row.name} items={row.items} finishedAt={row.finishedAt} isExpanded={row.isExpanded} onToggle={toggleGraph} />
              )}
              {row.kind === "item" && (
                <CompletedItemRow
                  desktop={desktop}
                  item={row.item}
                  isExpanded={row.isExpanded}
                  nested={row.nested === true}
                  workerByKey={workerByKey}
                  onToggleGraph={toggleGraph}
                  onOpenWorker={onOpenWorker}
                  onActivateStep={handleActivateStep}
                />
              )}
              {row.kind === "footer-loading" && (
                <div className="type-meta work-panel-muted flex items-center justify-center gap-2 py-3">
                  <StatusShimmer text="Loading…" />
                </div>
              )}
              {row.kind === "footer-error" && nextErrorInfo !== null && (
                <div className="flex items-center justify-between gap-3 px-[var(--row-bleed-x)] py-2">
                  <p role="alert" title={errorTitle(nextErrorInfo)} className="type-row min-w-0 truncate text-danger">
                    {errorLine(nextErrorInfo)}
                  </p>
                  <Button type="button" variant="ghost" size="sm" onClick={query.retry} className="shrink-0">
                    Retry
                  </Button>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </PanelBody>
  );
});
