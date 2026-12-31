import remarkBreaks from "remark-breaks";
import remarkCjkFriendly from "remark-cjk-friendly/parseOnly";
import remarkCjkFriendlyGfmStrikethrough from "remark-cjk-friendly-gfm-strikethrough/parseOnly";
import remarkGfm from "remark-gfm";
import { REPORT_END, REPORT_START, linkNodesOf, parseLocalHref, sanitizeAgentText, sentFileUrl, type MdNode, type SentFile } from "../shared/index.ts";
import { remarkBareUrls } from "../shared/bare-url.ts";
import { remarkMath } from "../shared/remark-math.ts";
import { remarkChartBlocks } from "./charts/remark-chart-blocks.ts";

export const SENT_FILE_ATTR = "data-sent-file";

// Unmatched local paths become plain text so the browser never requests them.
function flattenLocalLinks(tree: MdNode, unmatched: ReadonlySet<MdNode>): void {
  const definitions = new Map<string, string>();
  const collect = (node: MdNode) => {
    if (node.type === "definition" && node.identifier !== undefined && typeof node.url === "string") definitions.set(node.identifier, node.url);
    for (const child of node.children ?? []) collect(child);
  };
  collect(tree);
  const isLocal = (node: MdNode) => {
    if (unmatched.has(node)) return true;
    if (node.type !== "imageReference" && node.type !== "linkReference") return false;
    const url = node.identifier === undefined ? undefined : definitions.get(node.identifier);
    return url !== undefined && parseLocalHref(url) !== null;
  };
  const flatten = (node: MdNode) => {
    if (node.children === undefined) return;
    node.children = node.children.flatMap((child): MdNode[] => {
      if (!isLocal(child)) {
        flatten(child);
        return [child];
      }
      if (child.type === "image" || child.type === "imageReference") return [{ type: "text", value: child.alt ?? "" }];
      flatten(child);
      return child.children ?? [];
    });
  };
  flatten(tree);
}

function remarkSentFiles(files: SentFile[], url: (path: string) => string) {
  const index = new Map(files.map((file, i) => [file.href, i]));
  return () => (tree: MdNode) => {
    const unmatched = new Set<MdNode>();
    for (const node of linkNodesOf(tree)) {
      const i = index.get(node.url!);
      const file = i === undefined ? undefined : files[i]!;
      if (file !== undefined) {
        node.url = file.id === null ? "" : url(sentFileUrl({ id: file.id, name: file.name }));
        node.data = { ...node.data, hProperties: { [SENT_FILE_ATTR]: String(i) } };
      } else if (parseLocalHref(node.url!) !== null) {
        unmatched.add(node);
      }
    }
    flattenLocalLinks(tree, unmatched);
  };
}

// remark-cjk-friendly must run after remarkGfm so emphasis next to CJK punctuation closes correctly.
export const messagePlugins = (files: SentFile[], url: (path: string) => string) =>
  [remarkGfm, remarkMath, remarkBareUrls, remarkCjkFriendly, remarkCjkFriendlyGfmStrikethrough, remarkBreaks, remarkChartBlocks, remarkSentFiles(files, url)];

export function displayText(text: string): string {
  const clean = sanitizeAgentText(text);
  const end = clean.lastIndexOf(REPORT_END);
  const start = end === -1 ? -1 : clean.lastIndexOf(REPORT_START, end);
  if (start === -1) return clean;
  const items = clean
    .slice(start + REPORT_START.length, end)
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .map((line) => `- ${line}`);
  return `${clean.slice(0, start).trimEnd()}\n\n---\n\n${items.join("\n")}\n\n${clean.slice(end + REPORT_END.length).trim()}`.trim();
}
