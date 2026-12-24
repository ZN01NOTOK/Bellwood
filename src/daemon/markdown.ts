import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { remarkBareUrls } from "../shared/bare-url.ts";
import { linkNodesOf, type MdNode } from "../shared/sent-files.ts";

export const markdownParser = unified().use(remarkParse).use(remarkGfm).use(remarkBareUrls);

const WEB_URL = /^https?:\/\//iu;

export function extractReportPrUrl(pr: string | null | undefined): string | null {
  if (!pr) return null;
  // Agents often wrap the address in backticks, which would hide it from the parser.
  const tree = markdownParser.parse(pr.trim().replaceAll("`", " ")) as MdNode;
  return linkNodesOf(tree).find((node) => WEB_URL.test(node.url ?? ""))?.url ?? null;
}
