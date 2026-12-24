import { memo } from "react";
import { useWorkerNow } from "../../../data-view.ts";
import { useClient } from "../../../device-scope.tsx";
import { MINUTE_TICK_MS } from "../../../limits.ts";
import { formatDuration } from "../../../step-labels.ts";
import { Row } from "../../../ui/row.tsx";
import type { TargetState } from "../../../ui/status-glyphs.tsx";
import { useNow } from "../../../useNow.ts";

/** How long a Worker has been at it, in whole minutes once there is one. Empty when nothing on record says so. */
export function WorkingTime({ conversationId }: { conversationId: number }) {
  const { state, at } = useWorkerNow(useClient().device, conversationId);
  const now = useNow(MINUTE_TICK_MS);
  if (state !== "working" || at === null) return "";
  const spent = Math.max(0, now - at);
  return formatDuration(spent < MINUTE_TICK_MS ? Math.floor(spent / 1000) * 1000 : Math.floor(spent / MINUTE_TICK_MS) * MINUTE_TICK_MS);
}

/** One Worker. Its values are plain, so a group that is read again draws only the rows that changed. */
export const MemberRow = memo(function MemberRow({ name, state, end, timed = false, conversationId, markRow, onOpenWorker }: {
  name: string;
  state?: TargetState | undefined;
  end?: string;
  timed?: boolean;
  conversationId: number;
  markRow: (node: HTMLElement | null) => void;
  onOpenWorker: (conversationId: number) => void;
}) {
  return (
    <li ref={markRow}>
      <Row name={name} state={state} end={timed ? <WorkingTime conversationId={conversationId} /> : end || undefined} onClick={() => onOpenWorker(conversationId)} />
    </li>
  );
});
