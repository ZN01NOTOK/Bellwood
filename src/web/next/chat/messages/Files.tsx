import type { MessageId } from "../../../../shared/index.ts";
import { TargetFileCard } from "../../../ui/row.tsx";
import { TargetImage } from "../../../ui/image.tsx";
import { useChatActs } from "./chat-acts.ts";
import type { ChatFile } from "./files.ts";

/** The files of one message: pictures as they are, and a card for each of the rest. */
export function MessageFiles({ source, files, end = false, disabled = false }: { source: MessageId | string; files: readonly ChatFile[]; end?: boolean; disabled?: boolean }) {
  const { onOpenFile, onPicture } = useChatActs();
  if (files.length === 0) return null;
  const open = (file: ChatFile, url: string) => (onOpenFile ? onOpenFile(file) : void window.open(url, "_blank", "noopener"));
  return (
    <div className={end ? "flex flex-wrap justify-end gap-2" : "flex flex-wrap gap-2"}>
      {files.map((file) => {
        const url = disabled ? null : file.url;
        if (url === null) return <TargetFileCard key={file.key} name={file.name} disabled />;
        return file.isImage ? (
          <TargetImage key={file.key} src={url} alt={file.name} onOpen={() => onPicture?.(source, file)} />
        ) : (
          <TargetFileCard key={file.key} name={file.name} onOpen={() => open(file, url)} />
        );
      })}
    </div>
  );
}
