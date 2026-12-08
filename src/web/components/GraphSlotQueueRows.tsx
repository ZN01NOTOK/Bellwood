import { memo } from "react";
import type { TaskNodeKey } from "../../shared/index.ts";
import type { SlotQueueRow } from "../work-status.ts";
import { PanelRow } from "../ui/panel.tsx";
import { WorkStatusIcon } from "./WorkStatusIcon.tsx";

export const GraphSlotQueueRows = memo(function GraphSlotQueueRows({
  rows,
  onOpenStep,
}: {
  rows: readonly SlotQueueRow[];
  onOpenStep: (key: TaskNodeKey) => void;
}) {
  return (
    <ul className="mt-2">
      {rows.map((row) => (
        <li key={row.key}>
          <PanelRow
            density="standard"
            bleed="flow"
            data-slot-queue={row.key}
            aria-label={`${row.title}, ${row.text}`}
            title={row.text}
            onClick={() => onOpenStep(row.key)}
            className="h-auto min-h-8 py-1"
          >
            <WorkStatusIcon status="pending" />
            <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2 text-left">
              <span className="type-row max-w-full truncate">{row.title}</span>
              <span className="type-meta max-w-full min-w-0 break-words text-muted-foreground">{row.text}</span>
            </span>
          </PanelRow>
        </li>
      ))}
    </ul>
  );
});
