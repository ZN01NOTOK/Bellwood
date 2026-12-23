import { previewKindOf } from "../../../../shared/index.ts";
import { stagedFileMime } from "../../../staged-preview.ts";
import { TargetIconButton } from "../../../ui/button.tsx";
import { TargetImage } from "../../../ui/image.tsx";
import { Loader } from "../../../ui/loader.tsx";
import { TargetFileCard } from "../../../ui/row.tsx";
import { FileText, Video, X } from "../../../ui/target-icons.ts";
import type { StagedFile } from "../../../upload.ts";

/** One file on its way in: a picture as it is, and a card for any other. */
export function StagedItem({ item: { file, previewUrl }, busy, onRemove }: { item: StagedFile; busy: boolean; onRemove: () => void }) {
  if (!previewUrl) {
    const icon = previewKindOf(file.name, stagedFileMime(file)) === "video" ? Video : FileText;
    return <li className="flex max-w-full min-w-0"><TargetFileCard kind="attachment" name={file.name} icon={icon} busy={busy} onRemove={onRemove} /></li>;
  }
  return (
    <li className="flex max-w-full min-w-0 items-center gap-0.5">
      <TargetImage size="thumb" src={previewUrl} alt={file.name} />
      {busy ? <Loader /> : <TargetIconButton size="tiny" quiet aria-label={`Remove ${file.name}`} onClick={onRemove}><X /></TargetIconButton>}
    </li>
  );
}
