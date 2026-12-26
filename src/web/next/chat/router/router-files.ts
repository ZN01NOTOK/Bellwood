import { deliverableOriginOfFile } from "../../../../shared/index.ts";
import type { SentFile } from "../../../../shared/index.ts";
import { chatFilesOf } from "../messages/files.ts";
import type { ChatFile } from "../messages/files.ts";

/** Files that stand outside the conversation they came from. A copy that was handed over without its original has no place of its own in a message. */
export const handedFilesOf = (files: readonly SentFile[], url: (path: string) => string): ChatFile[] =>
  chatFilesOf(files, 0, url).map(({ sent, ...file }, i) => (deliverableOriginOfFile(files[i]!) && sent ? { ...file, sent } : file));
