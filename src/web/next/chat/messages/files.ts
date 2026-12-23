import { askOf, deliverableOriginOfFile, isImageMime, isSentImage, sentFilesOf, sentFilesOfDeliverables, sentFileUrl, uploadUrl } from "../../../../shared/index.ts";
import type { Attachment, Message, MdNode, MessageId, SentFile } from "../../../../shared/index.ts";
import { messagePlugins, SENT_FILE_ATTR } from "../../../markdown-files.ts";

export interface ChatFile {
  readonly key: string;
  readonly name: string;
  readonly mime: string;
  readonly size: number | null;
  /** Null when the file could not be kept. */
  readonly url: string | null;
  readonly isImage: boolean;
  /** The message that carries it and its place there, for files that a reply sent. */
  readonly sent?: { readonly messageId: MessageId; readonly index: number };
}

type UrlOf = (path: string) => string;

/** Every file of a reply, with the ones that its question hands over. */
export function filesOfReply(message: Message): SentFile[] {
  const own = sentFilesOf(message);
  const handed = sentFilesOfDeliverables(askOf(message)?.deliverables ?? []);
  const known = new Set(own.map((file) => file.href));
  const extra = handed.filter((file) => !known.has(file.href));
  return extra.length === 0 ? own : [...own, ...extra];
}

export const chatFilesOf = (files: readonly SentFile[], messageId: MessageId, url: UrlOf): ChatFile[] =>
  files.map((file, index) => ({
    key: `${index}:${file.href}`,
    name: file.name,
    mime: file.mime,
    size: file.size,
    url: file.status === "saved" && file.id !== null ? url(sentFileUrl({ id: file.id, name: file.name })) : null,
    isImage: isSentImage(file),
    sent: deliverableOriginOfFile(file) ?? { messageId, index },
  }));

export const attachedFiles = (attachments: readonly Attachment[], url: UrlOf): ChatFile[] =>
  attachments.map((file) => ({ key: file.id, name: file.name, mime: file.mime, size: file.size, url: url(uploadUrl(file)), isImage: isImageMime(file.mime) }));

/** Takes out the lines that only link to a file which has a card under the text. */
const remarkFileCards = (files: readonly SentFile[]) => () => (tree: MdNode) => {
  const isCard = (node: MdNode): boolean => {
    const index = (node.data?.["hProperties"] as Record<string, string> | undefined)?.[SENT_FILE_ATTR];
    const file = index === undefined ? undefined : files[Number(index)];
    return node.type === "link" && file !== undefined && !isSentImage(file);
  };
  const isOnlyCards = ({ type, children = [] }: MdNode): boolean => {
    if (type === "listItem") return children.length > 0 && children.every(isOnlyCards);
    if (type !== "paragraph") return false;
    return children.some(isCard) && children.every((node) => isCard(node) || node.type === "break" || (node.type === "text" && /^\s*$/u.test(node.value ?? "")));
  };
  tree.children = (tree.children ?? []).flatMap((node) => {
    if (node.type !== "list") return isOnlyCards(node) ? [] : [node];
    const rows = (node.children ?? []).filter((row) => !isOnlyCards(row));
    return rows.length === 0 ? [] : [{ ...node, children: rows }];
  });
};

export const replyPlugins = (files: SentFile[], url: UrlOf) => [...messagePlugins(files, url), remarkFileCards(files)];
