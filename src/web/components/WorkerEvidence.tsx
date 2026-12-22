import { createContext, useLayoutEffect, useRef } from "react";
import { useStore } from "zustand";
import type { WorkerMatch } from "../../shared/task-groups.ts";
import { Button } from "../ui/button.tsx";
import type { DraftSlot, StagedFiles } from "../upload.ts";
import { reportLabel } from "../worker-facts.ts";
import { useWorkAccess } from "../work-visit.ts";
import { CopyButton } from "./Messages.tsx";

export const WorkerFacts = createContext<WorkerMatch | null | undefined>(undefined);

function Unsent({ draft, staging }: { draft: DraftSlot; staging: StagedFiles }) {
  const text = useStore(draft.store);
  if (!text && !staging.files.length) return null;
  return <div className="max-h-24 overflow-auto">
    {text && <div className="flex items-start gap-2">
      <p className="min-w-0 flex-1 whitespace-pre-wrap wrap-anywhere">{text}</p><CopyButton text={text} />
    </div>}
    {staging.files.map(f => <p className="truncate" title={f.file.name} key={f.key}>{f.file.name}</p>)}
  </div>;
}

export function WorkerEvidence({ worker, draft, staging, ended }: {
  worker: WorkerMatch | null; draft: DraftSlot; staging: StagedFiles; ended: boolean;
}) {
  const access = useWorkAccess();
  const reports = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (access?.visible && access.visit.focusAction === "reports" && reports.current) {
      access.visit.focus();
      reports.current.focus({ preventScroll: true });
    }
  }, [access, worker]);
  const taskGroup = worker?.taskGroup;
  const latestReport = worker?.latestReport;
  if (!ended && !(taskGroup && latestReport)) return null;
  return <div className="type-row rounded-panel bg-panel px-4 py-2 in-[[data-shell=desktop]]:mb-2">
    {ended && <Unsent draft={draft} staging={staging} />}
    <div className="flex items-center justify-between gap-2">
      <div role="status" className="min-w-0">
        {(latestReport || worker?.failure) && <p>{reportLabel(latestReport, worker?.failure)}</p>}
        {ended && <p className="type-meta text-muted-foreground" title={worker?.endedAt ? new Date(worker.endedAt).toLocaleString() : undefined}>Worker ended</p>}
      </div>
      {access && taskGroup && latestReport &&
        <Button ref={reports} variant="ghost" size="sm" className="shrink-0" onClick={() => {
          access.visit.focus("reports");
          access.open({ view: "reports", groupId: taskGroup.id, workerId: worker.workerId });
        }}>View reports</Button>}
    </div>
  </div>;
}
