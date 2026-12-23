import type { WorkerEntry } from "../../../selectors.ts";
import { Empty } from "../../../ui/empty.tsx";
import { TargetPanel } from "../../../ui/panel.tsx";
import { GroupTitle, Row } from "../../../ui/row.tsx";
import { useWorkPlace } from "../../../useWorkAnchor.ts";
import type { WorkAccess } from "../../../work-visit.ts";
import { homeLines } from "./group-order.ts";
import { MemberRow } from "./MemberRow.tsx";

/** The first page of Work. An older computer has no pages behind this one, so it comes without access and its groups open nothing. */
export function WorkHome({ access, workers, onClose, onOpenWorker }: {
  access: WorkAccess | null;
  workers: readonly WorkerEntry[];
  onClose: () => void;
  onOpenWorker: (conversationId: number) => void;
}) {
  const lines = homeLines(workers);
  const { bodyRef, rowRef } = useWorkPlace(access, true, undefined, { order: lines.map((line) => line.key).join() });
  return (
    <TargetPanel title="Work" bodyRef={bodyRef} onClose={onClose}>
      {lines.length === 0 ? <Empty>Nothing running</Empty> : (
        <section aria-label="In progress">
          <GroupTitle flush name="In progress" />
          <ul>
            {lines.map((line) => line.kind === "group" ? (
              <li key={line.key} ref={rowRef(line.key)}>
                <Row name={line.name} state={line.fact.state} end={line.fact.end || undefined} onClick={access ? () => access.open({ view: "group", groupId: line.groupId }) : undefined} />
              </li>
            ) : (
              <MemberRow key={line.key} name={line.name} state={line.fact.state} end={line.fact.end} timed={line.fact.timed} conversationId={line.conversationId} markRow={rowRef(line.key)} onOpenWorker={onOpenWorker} />
            ))}
          </ul>
        </section>
      )}
    </TargetPanel>
  );
}
