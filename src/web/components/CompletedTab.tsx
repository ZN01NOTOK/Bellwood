import { defaultRangeExtractor, observeElementRect, useVirtualizer, type Range } from "@tanstack/react-virtual";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type * as React from "react";
import type { CompletedWorkItem, ConversationId, TaskGraph, TaskNodeKey, WorkerId } from "../../shared/index.ts";
import { cleanWorkerTitle, errorLine, errorText, errorTitle } from "../format.ts";
import { completedFlowOf } from "../graph-flow.ts";
import { MINUTE_TICK_MS } from "../limits.ts";
import { cn } from "../lib/utils.ts";
import { workersByWorkerId, type WorkerEntry } from "../selectors.ts";
import { Loader2, Maximize2 } from "../ui/icons.ts";
import type { CompletedWorkQuery } from "../useCompletedWork.ts";
import { useNow } from "../useNow.ts";
import { completedDayLabel, completedGraphToTaskGraph, completedKeyOf, prLabelOf, type CompletedDay } from "../work-panel-model.ts";
import { completedWorkStatusOf } from "../work-status.ts";
import { resolveBoundWorker } from "./GateDecisionCard.tsx";
import { GraphCanvas } from "./GraphCanvas.tsx";
import { WorkStatusIcon } from "./WorkStatusIcon.tsx";

const EMPTY_WORKERS: readonly WorkerEntry[] = [];

export interface CompletedTabProps {
  query: CompletedWorkQuery;
  workers?: readonly WorkerEntry[];
  onOpenWorker: (id: ConversationId) => void;
  onOpenGraphWorker?: (id: ConversationId) => void;
  onExpandGraph?: (graph: TaskGraph, stepKey?: TaskNodeKey) => void;
  onNeedWorkers?: (ids: WorkerId[]) => void;
}

type FlatRow =
  | { kind: "day"; key: string; day: CompletedDay; isFirst: boolean }
  | { kind: "item"; key: string; item: CompletedWorkItem; isExpanded: boolean }
  | { kind: "footer-error"; key: string }
  | { kind: "footer-loading"; key: string };

const OVERSCAN_ROWS = 8;
const LOAD_MORE_THRESHOLD_ROWS = 4;
const LOAD_MORE_SCROLL_PX = 160;
const UNSIZED_VIEWPORT_ROWS = 200;

const pad2 = (n: number) => String(n).padStart(2, "0");

function DayLabel({ dayStart }: { dayStart: number }) {
  return completedDayLabel(dayStart, useNow(MINUTE_TICK_MS));
}

function formatClockTime(ms: number): string {
  const d = new Date(ms);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function headRange(count: number): number[] {
  const len = Math.min(count, UNSIZED_VIEWPORT_ROWS);
  return Array.from({ length: len }, (_, i) => i);
}

function estimateRowHeight(row: FlatRow): number {
  if (row.kind === "day") return row.isFirst ? 36 : 44;
  if (row.kind === "footer-error" || row.kind === "footer-loading") return 40;
  if (row.item.kind === "graph" && row.isExpanded) {
    return 30 + 84;
  }
  return 30;
}

const CompletedItemRow = memo(function CompletedItemRow({
  item,
  isExpanded,
  workerByKey,
  onToggleGraph,
  onOpenWorker,
  onActivateStep,
  onExpandGraph,
}: {
  item: CompletedWorkItem;
  isExpanded: boolean;
  workerByKey: ReadonlyMap<WorkerId, WorkerEntry>;
  onToggleGraph: (key: string) => void;
  onOpenWorker: (id: ConversationId) => void;
  onActivateStep: (graph: TaskGraph, stepKey: TaskNodeKey) => void;
  onExpandGraph?: ((graph: TaskGraph, stepKey?: TaskNodeKey) => void) | undefined;
}) {
  const key = completedKeyOf(item);
  const status = completedWorkStatusOf(item);
  const cancelled = status === "cancelled";
  const displayTitle = item.kind === "worker" ? cleanWorkerTitle(item.title) : item.title;
  const prLabel = prLabelOf(item.prUrl);
  const clockTime = formatClockTime(item.finishedAt);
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

  const handleExpandFull = useCallback(() => {
    if (expandedGraph !== null && onExpandGraph !== undefined) onExpandGraph(expandedGraph);
  }, [expandedGraph, onExpandGraph]);

  const handleSelectStep = useCallback(
    (stepKey: TaskNodeKey) => {
      if (expandedGraph !== null) onActivateStep(expandedGraph, stepKey);
    },
    [expandedGraph, onActivateStep],
  );

  return (
    <div>
      <div
        data-completed-key={key}
        data-cancelled={cancelled || undefined}
        data-expanded={isExpanded || undefined}
        className="work-completed-row h-7.5 pointer-coarse:min-h-11"
        onClick={(event) => {
          if ((event.target as Element).closest("a, button") !== null) return;
          handleActivate();
        }}
      >
        <button
          type="button"
          aria-expanded={item.kind === "graph" ? isExpanded : undefined}
          aria-label={`${displayTitle}, ${cancelled ? "cancelled" : "done"}`}
          title={item.title}
          onClick={handleActivate}
          className="work-completed-trigger"
        >
          <WorkStatusIcon status={status} />
          <span
            className={cn("min-w-0 flex-1 truncate text-left text-minor", cancelled ? "work-completed-title-cancelled" : "work-completed-title")}
            title={item.title}
          >
            {displayTitle}
          </span>
        </button>
        {prLabel !== null && item.prUrl !== null && (
          <a
            href={item.prUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="work-completed-pr shrink-0 text-xs tabular-nums"
          >
            {prLabel}
          </a>
        )}
        <time dateTime={new Date(item.finishedAt).toISOString()} className="work-completed-time shrink-0 text-xs tabular-nums">
          {clockTime}
        </time>
        {item.kind === "graph" && onExpandGraph !== undefined && (
          <button
            type="button"
            aria-label={`Expand ${item.title}`}
            title={`Expand ${item.title}`}
            onClick={handleExpandFull}
            className="work-expand-btn touch-target shrink-0"
          >
            <Maximize2 className="size-3.5" aria-hidden="true" />
          </button>
        )}
      </div>
      {expandedFlow !== null && expandedGraph !== null && (
        <div className="work-completed-exp">
          <GraphCanvas
            flow={expandedFlow}
            graph={expandedGraph}
            workerByKey={workerByKey}
            onSelectStep={handleSelectStep}
            onExpandGraph={onExpandGraph !== undefined ? handleExpandFull : undefined}
            expandLabel={`Expand ${item.title}`}
          />
        </div>
      )}
    </div>
  );
});

export const CompletedTab = memo(function CompletedTab({
  query,
  workers = EMPTY_WORKERS,
  onOpenWorker,
  onOpenGraphWorker,
  onExpandGraph,
  onNeedWorkers,
}: CompletedTabProps): React.ReactElement {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [expandedKeys, setExpandedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [unsized, setUnsized] = useState(false);
  const [pendingWorkerId, setPendingWorkerId] = useState<WorkerId | null>(null);
  const workerByKey = useMemo(() => workersByWorkerId(workers), [workers]);
  const openGraphWorker = onOpenGraphWorker ?? onOpenWorker;

  useEffect(() => {
    if (pendingWorkerId === null) return;
    const loaded = workerByKey.get(pendingWorkerId);
    if (loaded !== undefined) {
      setPendingWorkerId(null);
      openGraphWorker(loaded.conversationId);
    }
  }, [pendingWorkerId, workerByKey, openGraphWorker]);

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
    if (missing.size > 0) onNeedWorkers([...missing]);
  }, [query.days, expandedKeys, workerByKey, onNeedWorkers]);

  const handleActivateStep = useCallback(
    (graph: TaskGraph, stepKey: TaskNodeKey) => {
      const node = graph.nodes.find((n) => n.key === stepKey);
      if (node === undefined) return;
      const bound = resolveBoundWorker(node, workerByKey);
      if (bound.worker !== null) {
        setPendingWorkerId(null);
        openGraphWorker(bound.worker.conversationId);
        return;
      }
      if (bound.workerId !== null && onNeedWorkers !== undefined) {
        setPendingWorkerId(bound.workerId);
        onNeedWorkers([bound.workerId]);
        return;
      }
      setPendingWorkerId(null);
      onExpandGraph?.(graph, stepKey);
    },
    [workerByKey, openGraphWorker, onNeedWorkers, onExpandGraph],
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
      for (const item of day.items) {
        const key = completedKeyOf(item);
        list.push({ kind: "item", key, item, isExpanded: item.kind === "graph" && expandedKeys.has(key) });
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
    return (
      <div className="flex flex-1 items-center justify-center gap-2 px-5 py-8 text-minor work-panel-muted">
        <Loader2 className="size-pixel-md" aria-hidden="true" />
        <span>Loading…</span>
      </div>
    );
  }

  if (query.status === "error") {
    const info = errorText(query.error);
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-2 px-5 py-8 text-center">
        <p role="alert" title={errorTitle(info)} className="text-minor text-danger">
          {errorLine(info)}
        </p>
        <button type="button" onClick={query.retry} className="work-retry-btn touch-target text-minor font-medium">
          Retry
        </button>
      </div>
    );
  }

  if (query.days.length === 0) {
    return (
      <div className="flex flex-1 items-center justify-center px-5 py-8 text-minor work-panel-muted">
        Nothing completed yet
      </div>
    );
  }

  const nextErrorInfo = query.error !== null ? errorText(query.error) : null;

  return (
    <div
      ref={scrollRef}
      onScroll={handleScroll}
      className="right-rail-scroll work-panel-scroll min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-y-contain [contain:layout_style]"
    >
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
              {row.kind === "item" && (
                <CompletedItemRow
                  item={row.item}
                  isExpanded={row.isExpanded}
                  workerByKey={workerByKey}
                  onToggleGraph={toggleGraph}
                  onOpenWorker={onOpenWorker}
                  onActivateStep={handleActivateStep}
                  onExpandGraph={onExpandGraph}
                />
              )}
              {row.kind === "footer-loading" && (
                <div className="flex items-center justify-center gap-2 py-3 text-minor work-panel-muted">
                  <Loader2 className="size-pixel-sm" aria-hidden="true" />
                  <span>Loading…</span>
                </div>
              )}
              {row.kind === "footer-error" && nextErrorInfo !== null && (
                <div className="flex items-center justify-between gap-3 py-2.5">
                  <p role="alert" title={errorTitle(nextErrorInfo)} className="min-w-0 truncate text-minor text-danger">
                    {errorLine(nextErrorInfo)}
                  </p>
                  <button type="button" onClick={query.retry} className="work-retry-btn touch-target shrink-0 text-minor font-medium">
                    Retry
                  </button>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
});
