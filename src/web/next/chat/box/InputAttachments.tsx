import type { WorkerPick } from "../../../../shared/index.ts";
import { useModelCatalogs } from "../../../models.tsx";
import type { CardOwner } from "../../../read-scope.ts";
import { TargetIconButton } from "../../../ui/button.tsx";
import { Chip } from "../../../ui/chip.tsx";
import { X } from "../../../ui/target-icons.ts";
import type { StagedFiles } from "../../../upload.ts";
import { workerPickLabels } from "../../../worker-pick.ts";
import { StagedItem } from "./StagedFiles.tsx";

interface Choice {
  readonly onAgain: () => void;
  readonly onRemove: () => void;
}

/** What goes with the words: the project that Router’s message is for, the model for Workers, and files. */
export function InputAttachments({ target, pick, staging, owner }: {
  target: Choice & { readonly name: string } | null;
  pick: Choice & { readonly value: WorkerPick } | null;
  staging: Pick<StagedFiles, "files" | "busy" | "remove">;
  owner: CardOwner;
}) {
  const { files, busy } = staging;
  const catalogs = useModelCatalogs(false);
  return (
    <>
      {target && (
        <div className="flex max-w-full min-w-0 items-center gap-1">
          <Chip disabled={busy} onClick={target.onAgain}>{`To ${target.name}`}</Chip>
          <TargetIconButton size="tiny" quiet aria-label="Let Router pick the project" disabled={busy} onClick={target.onRemove}><X /></TargetIconButton>
        </div>
      )}
      {pick && (
        <div className="flex max-w-full min-w-0 items-center gap-1">
          <Chip disabled={busy} onClick={pick.onAgain}>{`Workers: ${workerPickLabels(pick.value, catalogs).join(" ")}`}</Chip>
          <TargetIconButton size="tiny" quiet aria-label="Remove the Worker model" disabled={busy} onClick={pick.onRemove}><X /></TargetIconButton>
        </div>
      )}
      {files.length > 0 && (
        <ul aria-label="Files to send" className="contents">
          {files.map((item) => <StagedItem key={item.key} item={item} owner={owner} busy={busy} onRemove={() => staging.remove(item.key)} />)}
        </ul>
      )}
    </>
  );
}
