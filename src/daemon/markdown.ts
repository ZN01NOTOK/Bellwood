import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { MARK, remarkBareUrls } from "../shared/bare-url.ts";
import type { MdNode } from "../shared/sent-files.ts";

export const markdownParser = unified().use(remarkParse).use(remarkGfm).use(remarkBareUrls);

const WEB_URL = /^https?:\/\//iu;
const WEB_URL_IN_TEXT = /https?:\/\/[^\s<>)"'\]]*[^\s<>)"'\].,;:!?*_~]/iu;

/** Addresses of links and images in reading order, with references resolved to their definitions. */
function linkUrlsOf(tree: MdNode): string[] {
  const nodes: MdNode[] = [];
  const walk = (node: MdNode) => {
    nodes.push(node);
    node.children?.forEach(walk);
  };
  walk(tree);
  const definitions = nodes.filter((node) => node.type === "definition");
  return nodes.flatMap((node) => {
    const reference = node.type === "linkReference" || node.type === "imageReference";
    const target = reference ? definitions.find((definition) => definition.identifier === node.identifier) : node;
    return node.type !== "definition" && target?.url !== undefined ? [target.url] : [];
  });
}

export function extractReportPrUrl(pr: string | null | undefined): string | null {
  if (!pr) return null;
  // Agents often wrap the address in backticks, which would hide it from the parser.
  const text = pr.trim().replaceAll("`", " ");
  const linked = linkUrlsOf(markdownParser.parse(text) as MdNode).find((url) => WEB_URL.test(url));
  // HTML, code and unused definitions hold addresses the parser does not report as links.
  return linked ?? text.split(MARK).flatMap((part) => WEB_URL_IN_TEXT.exec(part) ?? [])[0] ?? null;
}
