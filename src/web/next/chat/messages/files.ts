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

/** An upload is never empty, so no size means that it is not known. */
export const attachedFiles = (attachments: readonly Attachment[], url: UrlOf): ChatFile[] =>
  attachments.map((file) => ({ key: file.id, name: file.name, mime: file.mime, size: file.size || null, url: url(uploadUrl(file)), isImage: isImageMime(file.mime) }));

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

const isPicture = (node: MdNode) => node.type === "image" && Boolean(node.url);
interface Positioned extends MdNode {
  position?: { start: { offset?: number }; end: { offset?: number } };
}
const isOnlyPictures = ({ type, children = [] }: MdNode) =>
  type === "paragraph" && children.some(isPicture) && children.every((node) => isPicture(node) || node.type === "break" || (node.type === "text" && /^\s*$/u.test(node.value ?? "")));

/** Pictures with no words between them stand on one line and are small, like several pictures in a message of the reader. */
const remarkPictureRows = () => (tree: MdNode, file: object) => {
  const nodes: Positioned[] = [];
  let line: Positioned | null = null;
  for (const node of (tree.children ?? []) as Positioned[]) {
    if (line !== null && isOnlyPictures(node)) {
      line.children = [...line.children!, ...node.children!];
      if (line.position && node.position) line.position = { start: line.position.start, end: node.position.end };
    } else nodes.push((line = isOnlyPictures(node) ? { ...node } : null) ?? node);
  }
  for (const node of nodes) {
    const pictures = isOnlyPictures(node) ? node.children!.filter(isPicture) : [];
    if (pictures.length < 2) continue;
    node.data = { hProperties: { className: "nc-pictures" } };
    node.children = pictures.map((picture) => ({ ...picture, data: { ...picture.data, hProperties: { ...(picture.data?.["hProperties"] as object | undefined), "data-size": "small" } } }));
  }
  const source = String(file);
  nodes.forEach((node) => markSection(node, source));
  tree.children = nodes;
};

function markSection(node: Positioned, source: string) {
  if (node.type === "footnoteDefinition") return;
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  if (start === undefined || end === undefined) return;
  const children: Positioned[] = node.children ?? [];
  const only = children.length === 1 ? children[0] : undefined;
  const text = only?.type === "text" && node.type !== "link" && node.type !== "linkReference" ? only.position : undefined;
  let cursor = end;
  for (let i = children.length - 1; i >= 0; i--) {
    const child = children[i]!;
    // Soft breaks split text into unpositioned siblings. Walk back from the next parser boundary.
    if (!child.position && child.type === "break") {
      cursor = source.lastIndexOf("\n", cursor - 1);
      if (source[cursor - 1] === "\r") cursor--;
    } else if (!child.position && child.type === "text" && child.value && cursor >= start + child.value.length) {
      child.position = { start: { offset: cursor - child.value.length }, end: { offset: cursor } };
    }
    cursor = child.position?.start.offset ?? cursor;
    if (text || (child.type === "text" && !child.value?.trim())) continue;
    markSection(child, source);
  }
  const props = { ...node.data?.hProperties as object, "data-source": `${text?.start.offset ?? start}:${text?.end.offset ?? end}` };
  node.data = { ...node.data, hProperties: props };
  if (node.type === "text") node.data.hName = "span";
}

export const replyPlugins = (files: SentFile[], url: UrlOf) => [...messagePlugins(files, url), remarkFileCards(files), remarkPictureRows];
