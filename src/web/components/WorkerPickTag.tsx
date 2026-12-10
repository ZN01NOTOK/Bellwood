import { useMemo } from "react";
import { vendorLabel, type WorkerPick } from "../../shared/index.ts";
import { cn } from "../lib/utils.ts";
import { useModelCatalogs } from "../models.tsx";
import { VendorMark } from "../ui/vendor-marks.tsx";
import { workerPickLabels } from "../worker-pick.ts";

export function useWorkerPickLabels(pick: WorkerPick): string[] {
  const catalogs = useModelCatalogs(false);
  return useMemo(() => workerPickLabels(pick, catalogs), [pick.vendor, pick.model, pick.effort, catalogs]);
}

export function AgentPickLabel({ labels, pick, className }: { labels: readonly string[]; pick: WorkerPick; className?: string }) {
  const name = labels[0] ?? vendorLabel(pick.vendor);
  const primary = pick.model === null ? name : labels[1] ?? pick.model;
  const effort = pick.effort === null ? undefined : labels[pick.model === null ? 1 : 2] ?? pick.effort;
  return (
    <span title={name} aria-label={[name, primary, effort].filter(Boolean).join(" ")} className={cn("inline-flex min-w-0 items-center gap-1", className)}>
      <VendorMark vendor={pick.vendor} />
      <span className="min-w-0 truncate font-normal text-foreground">{primary}</span>
      {effort !== undefined && <span className="shrink-0 text-muted-foreground">{effort}</span>}
    </span>
  );
}

export function WorkerPickParts({ labels, pick }: { labels: readonly string[]; pick: WorkerPick }) {
  return (
    <AgentPickLabel labels={labels} pick={pick} />
  );
}

export function WorkerPickTag({ pick, className }: { pick: WorkerPick; className?: string }) {
  const labels = useWorkerPickLabels(pick);
  return (
    <div role="group" aria-label="Worker model" title={labels[0]} className={cn("flex max-w-full items-center gap-2 rounded-xs bg-panel px-3 py-1 text-minor", className)}>
      <WorkerPickParts labels={labels} pick={pick} />
    </div>
  );
}
