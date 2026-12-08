import { memo } from "react";
import { formatDurationShort } from "../../shared/schedule.ts";
import { MINUTE_TICK_MS } from "../limits.ts";
import { cn } from "../lib/utils.ts";
import { useNow } from "../useNow.ts";
import type { GraphDelivery } from "../work-status.ts";
import { WorkStatusIcon } from "./WorkStatusIcon.tsx";

export const GraphDeliveryRow = memo(function GraphDeliveryRow({
  row,
  detail = false,
}: {
  row: NonNullable<GraphDelivery["row"]>;
  detail?: boolean;
}) {
  const now = useNow(MINUTE_TICK_MS);
  const elapsed = Math.max(0, now - row.since);
  const wait = row.wait.kind === "pm" ? "Waiting for the PM" : `Waiting for #${row.wait.watchId}: ${row.wait.body}`;
  return (
    <div
      data-graph-delivery
      className={cn(
        "type-row flex min-w-0 items-center gap-2",
        detail ? "rounded-panel border border-border bg-background px-4 py-3" : "mt-2 min-h-8",
      )}
    >
      <WorkStatusIcon status="waiting_pm" />
      <span className="flex min-w-0 flex-1 items-baseline gap-2">
        <span className="font-medium">Delivery</span>
        <span className="type-meta min-w-0 flex-1 truncate text-muted-foreground" title={wait}>
          {wait}
        </span>
        <span className="type-meta shrink-0 text-muted-foreground tabular-nums">
          {elapsed < MINUTE_TICK_MS ? "<1m" : formatDurationShort(Math.floor(elapsed / MINUTE_TICK_MS) * MINUTE_TICK_MS)}
        </span>
      </span>
    </div>
  );
});
