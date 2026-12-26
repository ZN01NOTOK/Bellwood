import remarkCjkFriendly from "remark-cjk-friendly/parseOnly";
import remarkCjkFriendlyGfmStrikethrough from "remark-cjk-friendly-gfm-strikethrough/parseOnly";
import { ROUTER_REPLY_MAX_CHARS } from "../../shared/limits.ts";
import { markdownParser } from "../../shared/markdown.ts";
import type { RouterAgentPlan } from "../../shared/router.ts";
import type { MdNode } from "../../shared/sent-files.ts";
import { processWorkReferences, WORK_REFERENCE_VERSION, type WorkReferenceSource, type WorkReferenceSources } from "../../shared/work-references.ts";

const parser = markdownParser().use(remarkCjkFriendly).use(remarkCjkFriendlyGfmStrikethrough);

type Reply = Pick<RouterAgentPlan, "reply" | "replyTruncated" | "referenceVersion" | "referenceSources">;

export function routerReply(text: string, referenceSources: WorkReferenceSources): Reply {
  const chars = [...text.trim()];
  const reply = chars.slice(0, ROUTER_REPLY_MAX_CHARS).join("");
  const result: Reply = { reply, ...(chars.length > ROUTER_REPLY_MAX_CHARS ? { replyTruncated: true } : {}) };
  if (!reply) return result;
  result.referenceVersion = WORK_REFERENCE_VERSION;
  if (!reply.includes("[[P")) return result;
  const used: Record<string, WorkReferenceSource> = {};
  processWorkReferences(parser.parse(reply) as MdNode, { referenceVersion: WORK_REFERENCE_VERSION, referenceSources }, ({ code, source }) => {
    if (code) used[code] = source;
  }, reply);
  if (Object.keys(used).length) result.referenceSources = used;
  return result;
}

export function storedRouterReply(plan: RouterAgentPlan | null): Reply {
  return {
    reply: plan?.reply ?? "",
    ...(plan?.replyTruncated ? { replyTruncated: true } : {}),
    ...(plan?.referenceVersion !== undefined ? { referenceVersion: plan.referenceVersion } : {}),
    ...(plan?.referenceSources ? { referenceSources: plan.referenceSources } : {}),
  };
}
