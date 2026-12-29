import type { ReactNode } from "react";
import type { MessageId } from "../../../../shared/index.ts";
import { TargetFileCard } from "../../../ui/row.tsx";
import { TargetImage } from "../../../ui/image.tsx";
import { useChatActs } from "./chat-acts.ts";
import type { ChatFile } from "./files.ts";

/** The files of one message: its pictures, then a card for each of the rest. Several pictures are small, so that many fit on one line. */
export function MessageFiles({ source, files, end = false, disabled = false }: { source: MessageId | string; files: readonly ChatFile[]; end?: boolean; disabled?: boolean }) {
  const { onOpenFile, onPicture } = useChatActs();
  if (files.length === 0) return null;
  const open = (file: ChatFile, url: string) => (onOpenFile ? onOpenFile(file) : void window.open(url, "_blank", "noopener"));
  const pictures: ReactNode[] = [];
  const cards: ReactNode[] = [];
  const isShown = (file: ChatFile) => file.isImage && file.url !== null && !disabled;
  const size = files.filter(isShown).length > 1 ? "small" : end ? "own" : "reply";
  for (const file of files) {
    const url = disabled ? null : file.url;
    if (url === null) cards.push(<TargetFileCard key={file.key} name={file.name} mime={file.mime} disabled />);
    else if (file.isImage) pictures.push(<TargetImage key={file.key} size={size} src={url} alt={file.name} onOpen={() => onPicture?.(source, file)} />);
    else cards.push(<TargetFileCard key={file.key} name={file.name} mime={file.mime} onOpen={() => open(file, url)} />);
  }
  const line = end ? "flex flex-wrap justify-end gap-2" : "flex flex-wrap gap-2";
  return (
    <div className="flex flex-col gap-2">
      {pictures.length > 0 && <div className={line}>{pictures}</div>}
      {cards.length > 0 && <div className={line}>{cards}</div>}
    </div>
  );
}
