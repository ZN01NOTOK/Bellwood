import { useReducer } from "react";
import type { PreviewFile } from "../../../components/FilePreview.tsx";
import type { ScrollPosition } from "../../../use-kept-scroll.ts";
import { FileView } from "./FileView.tsx";

/** A file from the tree or from a message. Trying again starts over, so an older answer cannot arrive in the new view. */
export function OpenFile({ file, position, onBack, backLabel, onClose }: {
  file: PreviewFile;
  /** Kept by the owner, for a file that can come back where it was. */
  position?: ScrollPosition | undefined;
  onBack?: (() => void) | undefined;
  backLabel?: string | undefined;
  onClose: () => void;
}) {
  const [attempt, again] = useReducer((n: number) => n + 1, 0);
  return <FileView key={`${attempt} ${file.url}`} file={file} position={position} onAgain={again} onBack={onBack} backLabel={backLabel} onClose={onClose} />;
}
