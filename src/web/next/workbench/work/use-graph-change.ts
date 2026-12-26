import { useLayoutEffect, useRef, useState } from "react";
import type { TaskGraph, TaskNode } from "../../../../shared/index.ts";
import { useDeviceRead, useReadMutation } from "../../../data-view.ts";
import { useClient } from "../../../device-scope.tsx";
import { LOCAL_DEVICE } from "../../../devices.ts";
import { completedWorkKey, useHubQueryClient } from "../../../query-client.ts";
import { failureOf } from "../worker/subject.ts";
import { canSkip } from "./graph-steps.ts";

const firstButton = (place: Element | null | undefined) => (place?.isConnected ? place.querySelector<HTMLButtonElement>("button:enabled") : null);

/** The change can take its own button away, and even the column, before the question can give the focus back. */
function useFocusAfter(asking: boolean) {
  const trigger = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const button = trigger.current;
    if (!asking || !button) return;
    const row = button.closest("li");
    const panel = button.closest(".t-panel");
    const work = document.querySelector<HTMLButtonElement>('button[aria-label="Work"][aria-pressed]');
    const here = location.hash;
    return () => queueMicrotask(() => {
      if (button.isConnected || location.hash !== here || document.activeElement !== document.body) return;
      const next = firstButton(row) ?? firstButton(panel?.querySelector('section[aria-label="Done"]')) ?? firstButton(panel) ?? firstButton(document.querySelector(".t-panel[data-place=side]")) ?? work;
      next?.focus({ preventScroll: true });
    });
  }, [asking]);
  return trigger;
}

/** One change to a running graph that is asked about first. It is offered again only once what it changed has another `version`. */
function useGraphChange({ graph, version, allowed, online, deviceName, failed, send }: {
  graph: Pick<TaskGraph, "pmId">;
  version: number;
  allowed: boolean;
  online: boolean;
  deviceName: string;
  /** What did not work, such as Could not cancel graph. */
  failed: string;
  send: (client: ReturnType<typeof useClient>) => Promise<unknown>;
}) {
  const client = useClient();
  const device = client.device ?? LOCAL_DEVICE;
  const writable = useDeviceRead(device).writable && online;
  const qc = useHubQueryClient();
  const [asking, setAsking] = useState(false);
  const trigger = useFocusAfter(asking);
  const { mutate, isPending, isSuccess, variables, error, reset } = useReadMutation<unknown, number>({
    reads: () => completedWorkKey(device, graph.pmId),
    send: () => send(client),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: completedWorkKey(device, graph.pmId) });
      void qc.invalidateQueries({ queryKey: ["work", device, graph.pmId] });
    },
  }, qc);
  const offered = writable && allowed && !(isSuccess && variables === version);
  if (!offered && asking) setAsking(false);
  return {
    offered,
    trigger,
    ask: () => {
      reset();
      setAsking(true);
    },
    question: {
      open: asking && offered,
      busy: isPending,
      error: error && failureOf(failed, error, deviceName),
      onConfirm: () => mutate(version, { onSuccess: () => setAsking(false) }),
      onClose: () => setAsking(false),
    },
  };
}

export const useGraphCancel = (graph: TaskGraph, online: boolean, deviceName: string) => useGraphChange({
  graph, version: graph.id, allowed: graph.status === "active", online, deviceName,
  failed: "Could not cancel graph", send: (client) => client.postTaskGraphCancel(graph.id),
});

export const useStepSkip = (graph: TaskGraph, node: TaskNode, online: boolean, deviceName: string) => useGraphChange({
  graph, version: node.updatedAt, allowed: canSkip(node, graph), online, deviceName,
  failed: "Could not skip step", send: (client) => client.postTaskGraphSkip(graph.id, node.key),
});
