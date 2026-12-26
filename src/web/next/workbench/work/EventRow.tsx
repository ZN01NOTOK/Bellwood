import { memo } from "react";
import type { GroupEvent, GroupReport } from "../../../../shared/task-groups.ts";
import { Row } from "../../../ui/row.tsx";
import { FileText, Pencil } from "../../../ui/target-icons.ts";
import { eventFact } from "./work-rows.ts";

const ICONS = { report: FileText, renamed: Pencil };

/** One thing that happened. `title` is what the Worker is called in the sessions at hand, which may not know it. */
export const EventRow = memo(function EventRow({ event, title, markRow, onOpenReport }: {
  event: GroupEvent;
  title: string | undefined;
  markRow: (node: HTMLElement | null) => void;
  onOpenReport: (report: GroupReport) => void;
}) {
  const { name, state, icon, end, report } = eventFact(event, () => title);
  return (
    <li ref={markRow}>
      <Row name={name} state={state} icon={icon && ICONS[icon]} end={end} onClick={report && (() => onOpenReport(report))} />
    </li>
  );
});
