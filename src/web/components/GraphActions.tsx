import { useMutation } from "@tanstack/react-query";
import { useRef, useState } from "react";
import type * as React from "react";
import { isTaskNodeUserBlocked, userBlockerCardText, type TaskGraph, type TaskNode } from "../../shared/index.ts";
import { useClient } from "../device-scope.tsx";
import { errorLine, errorText, errorTitle, type ErrorLike } from "../format.ts";
import { HEADER_ICON } from "../limits.ts";
import { useHubQueryClient } from "../query-client.ts";
import { Button } from "../ui/button.tsx";
import { Dialog, DialogClose, DialogContent, DialogFooter } from "../ui/dialog.tsx";
import { MoreHorizontal } from "../ui/icons.ts";
import { BusyIcon } from "../ui/status-glyphs.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover.tsx";
import { GateDecisionCard } from "./GateDecisionCard.tsx";
import { SandboxApprovalCard } from "./SandboxApprovalCard.tsx";
import { UserBlockerCard } from "./UserBlockerCard.tsx";
import { WorkStatusIcon } from "./WorkStatusIcon.tsx";

function CancelGraphDialog({
  graph,
  open,
  onOpenChange,
  returnFocusRef,
}: {
  graph: TaskGraph;
  open: boolean;
  onOpenChange: (next: boolean) => void;
  returnFocusRef: React.RefObject<HTMLButtonElement | null>;
}): React.ReactElement {
  const client = useClient();
  const qc = useHubQueryClient();
  const [error, setError] = useState<ErrorLike | null>(null);
  const cancel = useMutation(
    {
      mutationFn: () => client.postTaskGraphCancel(graph.id),
      onMutate: () => setError(null),
      onSuccess: () => {
        void qc.invalidateQueries({ queryKey: ["completed-work"] });
        onOpenChange(false);
      },
      onError: (cause) => setError(errorText(cause)),
    },
    qc,
  );
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (cancel.isPending) return;
        if (!next) setError(null);
        onOpenChange(next);
      }}
    >
      <DialogContent title="Cancel this task graph?" className="max-w-110" returnFocusRef={returnFocusRef}>
        <p className="type-prose">
          Unfinished steps in “{graph.title}” won't run. The project manager is told to wrap up any Workers still working. This can't be undone.
        </p>
        {error !== null && (
          <p role="alert" title={errorTitle(error)} className="type-row text-danger">
            {errorLine(error)}
          </p>
        )}
        <DialogFooter>
          <DialogClose asChild>
            <Button variant="ghost" size="sm" disabled={cancel.isPending}>
              Keep going
            </Button>
          </DialogClose>
          <Button variant="destructive" size="sm" disabled={cancel.isPending} onClick={() => cancel.mutate()}>
            {cancel.isPending && <BusyIcon aria-hidden="true" />}
            Cancel graph
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** The graph card's overflow menu; it only carries Cancel graph, so it renders for active graphs the viewer may change. */
export function GraphMenu({ graph }: { graph: TaskGraph }): React.ReactElement {
  const [menuOpen, setMenuOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const label = `More actions for ${graph.title}`;
  return (
    <>
      <Popover open={menuOpen} onOpenChange={setMenuOpen}>
        <PopoverTrigger asChild>
          <Button ref={trigger} data-work-graph-menu variant="ghost" size="icon" aria-label={label} title="More actions" className="-mr-2 shrink-0">
            <MoreHorizontal {...HEADER_ICON} aria-hidden="true" />
          </Button>
        </PopoverTrigger>
        <PopoverContent variant="menu" align="end" className="w-52">
          <button
            type="button"
            className="flex h-8 w-full cursor-pointer items-center rounded-pill px-3 text-left type-control text-foreground transition-colors hover:bg-hover focus-visible:outline-2 focus-visible:outline-border-focus pointer-coarse:min-h-11"
            onClick={() => {
              setMenuOpen(false);
              setConfirming(true);
            }}
          >
            Cancel graph…
          </button>
        </PopoverContent>
      </Popover>
      <CancelGraphDialog graph={graph} open={confirming && graph.status === "active"} onOpenChange={setConfirming} returnFocusRef={trigger} />
    </>
  );
}

/** A step that waits on the user but has no card in the chat answers here, under its graph. */
export function StepUserActionCard({ graph, node }: { graph: TaskGraph; node: TaskNode }): React.ReactElement {
  const client = useClient();
  const boundWorkerId = node.activeWorkerId ?? node.workerIds.at(-1) ?? null;
  return (
    <div
      data-decision-key={node.key}
      data-worker-id={boundWorkerId != null ? String(boundWorkerId) : undefined}
      data-worker-status-source={boundWorkerId != null ? "user-action" : undefined}
      tabIndex={-1}
      className="mt-2 grid scroll-mt-2 grid-cols-1 gap-2 focus-visible:outline-2 focus-visible:outline-border-focus"
    >
      <div className="flex min-w-0 items-center gap-2">
        <WorkStatusIcon status="waiting" workerId={boundWorkerId} statusSource="user-action" />
        <span className="type-row min-w-0 truncate text-foreground" title={node.title}>
          {node.title}
        </span>
        <span className="work-status-pill ml-auto shrink-0" data-status="waiting">
          Waiting on you
        </span>
      </div>
      {node.sandboxApproval != null ? (
        <SandboxApprovalCard key={node.sandboxApproval.id} approvalId={node.sandboxApproval.id} conversationId={graph.conversationId} text={node.sandboxApproval.text} />
      ) : node.userBlocker != null && isTaskNodeUserBlocked(node) ? (
        <UserBlockerCard blockerId={node.userBlocker.id} text={userBlockerCardText(node.userBlocker)} showStatus={false} />
      ) : (
        <GateDecisionCard key={node.gateAskMessageId ?? node.key} graphId={graph.id} pmId={graph.pmId} conversationId={graph.conversationId} node={node} client={client} />
      )}
    </div>
  );
}
