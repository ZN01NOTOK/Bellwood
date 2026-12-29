import { useStore } from "zustand";
import { useState } from "react";
import { previewKindOf } from "../../../../shared/index.ts";
import type { CardOwner } from "../../../read-scope.ts";
import { activeUploads } from "../../../client.ts";
import { stagedFileMime, stagedPreviewFileOf } from "../../../staged-preview.ts";
import { TargetIconButton } from "../../../ui/button.tsx";
import { TargetImage } from "../../../ui/image.tsx";
import { TargetLightbox } from "../../../ui/lightbox.tsx";
import { TargetFileCard } from "../../../ui/row.tsx";
import { FileText, Video, X } from "../../../ui/target-icons.ts";
import type { StagedFile } from "../../../upload.ts";

/** One file on its way in: a picture as it is, and a card for any other. */
export function StagedItem({ item, owner, busy, onRemove }: { item: StagedFile; owner: CardOwner; busy: boolean; onRemove: () => void }) {
  const { file } = item;
  const uploading = useStore(activeUploads(file)) > 0;
  const preview = stagedPreviewFileOf(item);
  const [opened, setOpened] = useState<string | null>(null);
  if (opened && opened !== preview?.url) setOpened(null);
  if (!preview) {
    const icon = previewKindOf(file.name, stagedFileMime(file)) === "video" ? Video : FileText;
    return <li className="flex max-w-full min-w-0"><TargetFileCard kind="attachment" name={file.name} icon={icon} busy={busy} onRemove={onRemove} /></li>;
  }
  return (
    <li className="flex max-w-full min-w-0 items-center gap-1">
      <TargetImage size="thumb" src={preview.url} alt={file.name} uploading={uploading} onOpen={() => setOpened(preview.url)} />
      {opened === preview.url && <TargetLightbox file={preview} src={preview.url} owner={owner} onClose={() => setOpened(null)} />}
      <TargetIconButton size="tiny" quiet disabled={busy} aria-label={`Remove ${file.name}`} onClick={onRemove}><X /></TargetIconButton>
    </li>
  );
}
