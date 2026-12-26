import type { TaskGraph, TaskNode } from "../../../../shared/index.ts";
import { Confirm } from "../../../ui/confirm.tsx";
import type { useGraphCancel } from "./use-graph-change.ts";

type Question = ReturnType<typeof useGraphCancel>["question"];

export function CancelGraph({ graph, question: { open, busy, error, onConfirm, onClose } }: { graph: TaskGraph; question: Question }) {
  return (
    <Confirm id={`cancel:${graph.id}`} verb="Cancel graph" out="Keep going" open={open} busy={busy} error={error} onConfirm={onConfirm} onClose={onClose}>
      Cancel “{graph.title}”? Unfinished steps will not run. The project manager will be asked to wrap up active Workers. You cannot undo this.
    </Confirm>
  );
}

export function SkipStep({ graph, node, question: { open, busy, error, onConfirm, onClose } }: { graph: TaskGraph; node: TaskNode; question: Question }) {
  return (
    <Confirm id={`skip:${graph.id}:${node.key}`} verb="Skip step" out="Keep it" open={open} busy={busy} error={error} onConfirm={onConfirm} onClose={onClose}>
      Skip “{node.title}”? Its work will not be done, and the steps that depend on it can start without it.
    </Confirm>
  );
}
