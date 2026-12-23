import { memo, useCallback, useEffect, useMemo } from "react";
import type * as React from "react";
import type { ConversationId, Message, MessageId, TaskGraphId, TaskNodeKey, WorkerId } from "../../shared/index.ts";
import { cleanWorkerTitle } from "../format.ts";
import { HEADER_ICON } from "../limits.ts";
import { boundWorkerIdsOf, workersByWorkerId, type WorkerEntry } from "../selectors.ts";
import { useMobileShell } from "../shell-layout.ts";
import { partitionActiveWorkers } from "../side-chat-selectors.ts";
import { Button } from "../ui/button.tsx";
import { ChevronRight, X } from "../ui/icons.ts";
import { PanelBody, PanelRow, PanelSection, PanelSectionHeader, PanelState } from "../ui/panel.tsx";
import { usePendingWorkerNavigation, type NeedWorkersFn } from "../usePendingWorkerNavigation.ts";
import { decisionsOf, type WorkWaiting } from "../work-overview-model.ts";
import type { ActiveWork } from "../work-panel-model.ts";
import { workerWorkStatusOf, WORK_STATUS_LABEL, WORK_STATUS_META } from "../work-status.ts";
import { useStatusWordShown } from "../ui/status-glyphs.tsx";
import { GraphCard, useGraphStepActivation } from "./GraphCard.tsx";
import { NeedsYouSection } from "./WorkOverviewRows.tsx";
import { glyphlessStatusData, WorkStatusIcon } from "./WorkStatusIcon.tsx";

const NOTHING_WAITING: WorkWaiting = { cards: [], steps: [], loading: false, retry: null };
const nowhere = () => {};

export interface ActiveTabProps {
  work: ActiveWork;
  workers: readonly WorkerEntry[];
  asks?: readonly Message[];
  waiting?: WorkWaiting | undefined;
  onOpenWorker: (id: ConversationId) => void;
  onOpenGraphWorker?: (id: ConversationId) => void;
  onOpenAsk: (id: MessageId) => void;
  onOpenRouter?: ((card: string) => void) | undefined;
  onNeedWorkers?: NeedWorkersFn;
  routeKey?: string;
  onCloseSideChat?: (id: ConversationId) => void | Promise<void>;
  closingSideChatIds?: ReadonlySet<ConversationId>;
  onSkipStep?: (graphId: TaskGraphId, key: TaskNodeKey) => void;
  skipDisabled?: boolean;
  readOnly?: boolean;
}

function WorkerListSection({
  label,
  entries,
  onOpenWorker,
  onCloseSideChat,
  closingSideChatIds,
}: {
  label: "Side chats" | "Workers";
  entries: readonly WorkerEntry[];
  onOpenWorker: (id: ConversationId) => void;
  onCloseSideChat?: (id: ConversationId) => void | Promise<void>;
  closingSideChatIds?: ReadonlySet<ConversationId>;
}): React.ReactElement | null {
  const wordShown = useStatusWordShown();
  if (entries.length === 0) return null;
  return (
    <PanelSection density="lg" aria-label={label}>
      <PanelSectionHeader label={label} count={entries.length} />
      <ul>
        {entries.map((worker) => {
          const title = cleanWorkerTitle(worker.title);
          const status = workerWorkStatusOf(worker);
          const closable = worker.workerKind === "side_chat" && onCloseSideChat !== undefined;
          return (
            <li
              key={worker.conversationId}
              data-worker-id={worker.workerId != null ? String(worker.workerId) : undefined}
              data-worker-status-source={worker.workerId != null ? "row" : undefined}
              className={closable ? "work-worker-item" : "flex min-w-0 items-center"}
            >
              <PanelRow
                density="standard"
                bleed={closable ? "none" : "flow"}
                aria-label={status === null ? title : `${title}, ${WORK_STATUS_LABEL[status]}`}
                title={worker.title}
                onClick={() => onOpenWorker(worker.conversationId)}
                className="min-w-0 flex-1"
              >
                <WorkStatusIcon status={status} workerId={worker.workerId} statusSource="row" />
                <span className="min-w-0 flex-1 truncate text-left" title={worker.title}>
                  {title}
                </span>
                {status !== null && wordShown(status) && <span className="type-meta shrink-0 text-muted-foreground" {...glyphlessStatusData(status, worker.workerId, "row")}>{WORK_STATUS_META[status].detailLabel}</span>}
                <ChevronRight className="work-row-chevron size-4 shrink-0" aria-hidden="true" />
              </PanelRow>
              {closable && (
                <Button
                  variant="ghost"
                  size="icon"
                  className="shrink-0 pointer-coarse:size-11"
                  title="Close side chat"
                  aria-label={`Close side chat ${title}`}
                  disabled={closingSideChatIds?.has(worker.conversationId)}
                  onClick={() => void onCloseSideChat(worker.conversationId)}
                >
                  <X {...HEADER_ICON} aria-hidden="true" />
                </Button>
              )}
            </li>
          );
        })}
      </ul>
    </PanelSection>
  );
}

export const ActiveTab = memo(function ActiveTab({
  work,
  workers,
  asks,
  waiting = NOTHING_WAITING,
  onOpenWorker,
  onOpenGraphWorker,
  onOpenAsk,
  onOpenRouter = nowhere,
  onNeedWorkers,
  routeKey,
  onCloseSideChat,
  closingSideChatIds,
  onSkipStep,
  skipDisabled,
  readOnly = false,
}: ActiveTabProps): React.ReactElement {
  const desktop = !useMobileShell();
  const { sideChats, taskWorkers } = partitionActiveWorkers(work.workers);
  const workerByKey = useMemo(() => workersByWorkerId(workers), [workers]);

  useEffect(() => {
    if (onNeedWorkers === undefined || work.graphs.length === 0) return;
    const missing = [...boundWorkerIdsOf(work.graphs)].filter((id) => !workerByKey.has(id));
    if (missing.length > 0) void onNeedWorkers(missing);
  }, [work.graphs, workerByKey, onNeedWorkers]);

  const openGraphWorker = onOpenGraphWorker ?? onOpenWorker;
  const { requestWorker, cancelPending } = usePendingWorkerNavigation({
    workerByKey,
    onOpenWorker: openGraphWorker,
    onNeedWorkers,
    scopeKey: routeKey,
  });

  const handleOpenWorkerById = useCallback(
    (workerId: WorkerId) => {
      requestWorker(workerId);
    },
    [requestWorker],
  );

  const { openCard, activateStep: handleActivateStep, openAsk } = useGraphStepActivation({ asks, workerByKey, onOpenAsk, requestWorker, cancelPending });

  // A step of a graph below already leads to its own question.
  const asked = useMemo(() => decisionsOf(waiting, work.graphs).filter(({ context }) => context === null), [waiting, work.graphs]);
  const askedCards = useMemo(() => asked.filter(({ key }) => waiting.cards.some((card) => card.key === key)).length, [asked, waiting.cards]);

  if (work.graphs.length === 0 && work.workers.length === 0 && asked.length === 0) {
    return <PanelState variant="empty" message="Nothing running" />;
  }

  return (
    <PanelBody mode="scroll">
      <NeedsYouSection items={asked} count={askedCards} onOpenAsk={openAsk} onOpenRouter={onOpenRouter} />
      <WorkerListSection
        label="Side chats"
        entries={sideChats}
        onOpenWorker={onOpenWorker}
        onCloseSideChat={onCloseSideChat}
        closingSideChatIds={closingSideChatIds}
      />
      {work.graphs.length > 0 && (
        <PanelSection density="lg" aria-label="Task graphs" className="work-graphs-section">
          <PanelSectionHeader label="Task graphs" count={work.graphs.length} className="mb-1" />
          <div className="work-graph-list">
            {work.graphs.map((graph) => (
              <GraphCard
                key={graph.id}
                desktop={desktop}
                graph={graph}
                workerByKey={workerByKey}
                openCardKey={openCard?.graphId === graph.id ? openCard.key : null}
                readOnly={readOnly}
                onActivateStep={handleActivateStep}
                onOpenWorkerById={handleOpenWorkerById}
                {...(!desktop && onSkipStep !== undefined ? { onSkipStep } : {})}
                {...(!desktop && skipDisabled !== undefined ? { skipDisabled } : {})}
              />
            ))}
          </div>
        </PanelSection>
      )}
      <WorkerListSection
        label="Workers"
        entries={taskWorkers}
        onOpenWorker={onOpenWorker}
      />
    </PanelBody>
  );
});
