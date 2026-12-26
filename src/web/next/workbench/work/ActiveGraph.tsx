import { useLayoutEffect, useRef, useState } from "react";
import type { TaskGraph } from "../../../../shared/index.ts";
import { useDeviceRead, useReadMutation } from "../../../data-view.ts";
import { useClient } from "../../../device-scope.tsx";
import { LOCAL_DEVICE } from "../../../devices.ts";
import { completedWorkKey, useHubQueryClient } from "../../../query-client.ts";
import { TargetIconButton } from "../../../ui/button.tsx";
import { Confirm } from "../../../ui/confirm.tsx";
import { Menu, MenuItem } from "../../../ui/menu.tsx";
import { Row } from "../../../ui/row.tsx";
import { MoreHorizontal } from "../../../ui/target-icons.ts";
import { failureOf } from "../worker/subject.ts";

export function ActiveGraph({ graph, online, deviceName }: { graph: TaskGraph; online: boolean; deviceName: string }) {
  const client = useClient();
  const device = client.device ?? LOCAL_DEVICE;
  const writable = useDeviceRead(device).writable && online;
  const qc = useHubQueryClient();
  const [confirming, setConfirming] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const button = trigger.current;
    if (!confirming || !button) return;
    // The last graph can take the whole column away before the dialog can restore focus.
    const panel = button.closest('section[aria-label="Work"]');
    const work = document.querySelector<HTMLButtonElement>('button[aria-label="Work"][aria-pressed]');
    const here = location.hash;
    return () => queueMicrotask(() => {
      if (button.isConnected || location.hash !== here || document.activeElement !== document.body) return;
      const next = panel?.isConnected ? panel.querySelector<HTMLButtonElement>('section[aria-label="Done"] button') : work;
      next?.focus({ preventScroll: true });
    });
  }, [confirming]);
  const { mutate, isPending, isSuccess, error, reset } = useReadMutation({
    reads: () => completedWorkKey(device, graph.pmId),
    send: () => client.postTaskGraphCancel(graph.id),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: completedWorkKey(device, graph.pmId) });
      void qc.invalidateQueries({ queryKey: ["work", device, graph.pmId] });
    },
  }, qc);
  if (!writable && confirming) setConfirming(false);
  return (
    <>
      <Row name={graph.title} actions={writable && !isSuccess && (
        <Menu align="end" trigger={<TargetIconButton ref={trigger} aria-label={`More actions for ${graph.title}`}><MoreHorizontal /></TargetIconButton>}>
          <MenuItem name="Cancel graph…" onSelect={() => { reset(); setConfirming(true); }} />
        </Menu>
      )} />
      <Confirm id={`cancel:${graph.id}`} open={confirming && writable} verb="Cancel graph" out="Keep going"
        busy={isPending} error={error && failureOf("Could not cancel graph", error, deviceName)}
        onConfirm={() => mutate(undefined, { onSuccess: () => setConfirming(false) })} onClose={() => setConfirming(false)}>
        Cancel “{graph.title}”? Unfinished steps will not run. The project manager will be asked to wrap up active Workers. You cannot undo this.
      </Confirm>
    </>
  );
}
