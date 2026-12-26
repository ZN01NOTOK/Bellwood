import { isDeviceId, type DeviceId } from "./api.ts";
import { literalText } from "./bare-url.ts";
import { normalizeName, type Message, type PmId, type ProjectId, type WorkerId } from "./domain.ts";
import { WORK_REFERENCE_NAME_MAX_CHARS } from "./limits.ts";
import type { MdNode } from "./sent-files.ts";

export const WORK_REFERENCE_VERSION = 1;
export type WorkReferenceVersion = typeof WORK_REFERENCE_VERSION;

export interface WorkReferenceSource {
  deviceId: DeviceId;
  pmId: PmId;
  pmCreatedAt: number;
  projectId: ProjectId;
}

export type WorkReferenceSources = Readonly<Record<string, WorkReferenceSource>>;
export type WorkReferenceContext = { referenceVersion?: unknown } & (
  | { source: WorkReferenceSource | null }
  | { referenceSources: WorkReferenceSources | undefined }
);

export type WorkReference = {
  source: WorkReferenceSource;
  label: string;
  code?: string;
} & ({ kind: "worker"; workerId: WorkerId } | { kind: "group"; groupId: number });

export function messageReferenceVersion({ sender, kind, meta }: Pick<Message, "sender" | "kind" | "meta">): WorkReferenceVersion | undefined {
  if (meta?.referenceVersion !== WORK_REFERENCE_VERSION) return;
  if (kind === "text" && sender === "agent") return WORK_REFERENCE_VERSION;
  if (kind === "worker" && sender === "system" && meta.event === "report") return WORK_REFERENCE_VERSION;
}

const positive = (value: number) => Number.isSafeInteger(value) && value > 0;

export function isWorkReferenceSource(source: WorkReferenceSource | null | undefined): source is WorkReferenceSource {
  return !!source && typeof source.deviceId === "string" && isDeviceId(source.deviceId)
    && positive(source.pmId) && positive(source.pmCreatedAt) && positive(source.projectId);
}

const REFERENCE = /^(?:(P[1-9]\d*)\/)?((Worker #|G)([1-9]\d*)(?: ([^[\]\r\n]+))?)$/u;

function resolveReference(text: string, context: WorkReferenceContext): WorkReference | null {
  const match = REFERENCE.exec(text);
  if (!match) return null;
  const [, code, label, prefix, digits, name] = match;
  const id = Number(digits);
  if (!positive(id) || (name !== undefined && normalizeName(name, WORK_REFERENCE_NAME_MAX_CHARS) !== name)) return null;
  const source = "source" in context
    ? code === undefined && context.source
    : code && context.referenceSources?.[code];
  if (!source || !isWorkReferenceSource(source)) return null;
  const target = prefix === "G" ? { kind: "group" as const, groupId: id } : { kind: "worker" as const, workerId: id };
  return { ...target, label: label!, source, ...(code && { code }) };
}

type Visit = (reference: WorkReference, markerLength: number) => MdNode | void;

interface Positioned extends MdNode {
  position?: { start: { offset?: number }; end: { offset?: number } };
}

/** Run before remarkBreaks or local link flattening discards source positions. Returning a node replaces just the marker. */
export function processWorkReferences(tree: MdNode, context: WorkReferenceContext, visit: Visit, markdown: string): void {
  if (context.referenceVersion !== WORK_REFERENCE_VERSION || !markdown?.includes("[[")) return;
  let depth = 0;
  function split(node: Positioned): MdNode[] {
    const text = node.value!;
    const position = node.position;
    if (position?.start.offset === undefined || position.end.offset === undefined) return [node];
    const raw = markdown.slice(position.start.offset, position.end.offset);
    const literal = raw === text ? text : literalText(node, text);
    let cursor = 0;
    let start = -1;
    let offset = 0;
    const parts: MdNode[] = [];
    for (const token of text.matchAll(/\[\[|\]\]|[\r\n\u2028\u2029]/gu)) {
      if (token[0] === "[[") {
        if (literal.slice(token.index, token.index + 2) === "[[" && depth++ === 0) start = token.index;
      } else if (token[0] === "]]") {
        if (!depth || --depth !== 0 || start < 0) continue;
        const marker = literal.slice(start, token.index + 2);
        if (marker.includes("\u0000")) continue;
        const index = raw.indexOf(marker, cursor);
        if (index < 0) continue;
        cursor = index + marker.length;
        const reference = resolveReference(marker.slice(2, -2), context);
        const replacement = reference && visit(reference, marker.length);
        if (!replacement) continue;
        if (offset < start) parts.push({ type: "text", value: text.slice(offset, start) });
        parts.push(replacement);
        offset = token.index + 2;
      } else depth = 0;
    }
    if (!offset) return [node];
    if (offset < text.length) parts.push({ type: "text", value: text.slice(offset) });
    return parts;
  }
  function walk(node: MdNode): MdNode[] {
    if (node.type === "text" && node.value) return split(node);
    if (node.type === "break" || node.type === "paragraph" || node.type === "tableCell" || node.type === "heading") depth = 0;
    if (node.children && node.type !== "link" && node.type !== "linkReference") node.children = node.children.flatMap(walk);
    return [node];
  }
  walk(tree);
}
