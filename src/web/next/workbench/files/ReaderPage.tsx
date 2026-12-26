import { memo } from "react";
import { DeviceScope } from "../../../device-scope.tsx";
import type { WorkPanelPreview } from "../../../file-preview-host.tsx";
import { OpenFile } from "./OpenFile.tsx";

/** A file that was opened from a conversation, read on the computer it came from. */
export const ReaderPage = memo(function ReaderPage({ preview, onBack, onClose }: {
  preview: WorkPanelPreview;
  onBack?: (() => void) | undefined;
  onClose: () => void;
}) {
  const { file, scope, reading } = preview;
  const page = <OpenFile file={file} reading={reading} onBack={onBack} onClose={onClose} />;
  return scope ? <DeviceScope client={scope.client} server={scope.server}>{page}</DeviceScope> : page;
});
