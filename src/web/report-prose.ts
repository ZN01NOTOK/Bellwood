import type { Options } from "react-markdown";
import remarkBreaks from "remark-breaks";
import remarkCjkFriendly from "remark-cjk-friendly/parseOnly";
import remarkCjkFriendlyGfmStrikethrough from "remark-cjk-friendly-gfm-strikethrough/parseOnly";
import remarkGfm from "remark-gfm";
import { remarkBareUrls } from "../shared/bare-url.ts";
import { remarkMath } from "../shared/remark-math.ts";
import { linkNodesOf, parseLocalHref, type MdNode } from "../shared/sent-files.ts";

/** A report names files of its computer. The browser would ask this address for them, so only their words are left. */
const remarkWithoutLocalFiles = () => (tree: unknown): void => {
  for (const node of linkNodesOf(tree as MdNode)) if (parseLocalHref(node.url!) !== null) node.url = "";
};

// remark-cjk-friendly must run after remarkGfm so emphasis next to CJK punctuation closes correctly.
export const REPORT_PLUGINS: NonNullable<Options["remarkPlugins"]> =
  [remarkGfm, remarkMath, remarkBareUrls, remarkCjkFriendly, remarkCjkFriendlyGfmStrikethrough, remarkBreaks, remarkWithoutLocalFiles];
