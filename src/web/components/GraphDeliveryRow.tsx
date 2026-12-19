import { memo } from "react";
import { formatDurationShort } from "../../shared/schedule.ts";
import { MINUTE_TICK_MS } from "../limits.ts";
import { cn } from "../lib/utils.ts";
import { useNow } from "../useNow.ts";
import { triggerWaitLabel, type GraphDelivery } from "../work-status.ts";
import { WorkGraphText } from "./WorkGraphText.tsx";
import { WorkStatusIcon } from "./WorkStatusIcon.tsx";

export const GraphDeliveryRow = memo(function GraphDeliveryRow({
  row,
  detail = false,
  compact = false,
}: {
  row: NonNullable<GraphDelivery["row"]>;
  detail?: boolean;
  compact?: boolean;
}) {
  const now = useNow(MINUTE_TICK_MS);
  const elapsed = Math.max(0, now - row.since);
  const wait = row.wait.kind === "pm" ? "Waiting for the PM" : triggerWaitLabel(row.wait);
  const body = (
    <div
      data-graph-delivery
      className={cn(
        "type-row flex min-w-0 items-center gap-2",
        detail ? "rounded-panel border border-border bg-background px-4 py-3" : compact ? "min-h-8" : "mt-2 min-h-8",
      )}
    >
      <WorkStatusIcon tone="graph" status="waiting_pm" />
      <span className="flex min-w-0 flex-1 items-baseline gap-2">
        <span className="font-medium">Delivery</span>
        <span className="type-meta min-w-0 flex-1 truncate text-muted-foreground" data-work-ellipsis={compact || undefined} title={wait}>
          {wait}
        </span>
        <span className="type-meta shrink-0 text-muted-foreground tabular-nums">
          {elapsed < MINUTE_TICK_MS ? "<1m" : formatDurationShort(Math.floor(elapsed / MINUTE_TICK_MS) * MINUTE_TICK_MS)}
        </span>
      </span>
    </div>
  );
  return compact ? <WorkGraphText label={`Delivery: ${wait}`} passive>{body}</WorkGraphText> : body;
});
