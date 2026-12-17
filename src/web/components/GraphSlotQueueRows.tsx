import { memo } from "react";
import type { SlotQueueRow } from "../work-status.ts";
import { WorkStatusIcon } from "./WorkStatusIcon.tsx";

export const GraphSlotQueueRows = memo(function GraphSlotQueueRows({ rows }: { rows: readonly SlotQueueRow[] }) {
  return (
    <ul className="mt-2">
      {rows.map((row) => (
        <li
          key={row.key}
          data-slot-queue={row.key}
          title={row.text}
          className="panel-row-bleed flex min-h-8 items-center gap-2 py-1 type-row text-foreground"
        >
          <WorkStatusIcon tone="graph" status="pending" />
          <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2 text-left">
            <span className="type-row max-w-full truncate">{row.title}</span>
            <span className="type-meta max-w-full min-w-0 break-words text-muted-foreground">{row.text}</span>
          </span>
        </li>
      ))}
    </ul>
  );
});
