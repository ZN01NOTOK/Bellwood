import { z } from "zod";
import { MAX_STEP_BASE_CHARS, REVIEW_PR_ID_MAX_CHARS, REVIEW_PR_URL_MAX_CHARS, STEP_SLOT_NAME_MAX_CHARS } from "./limits.ts";
import { requestId } from "./task-group-input.ts";
import type { WorkCapabilities } from "./task-groups.ts";

export const slotName = z.string().max(STEP_SLOT_NAME_MAX_CHARS).regex(/^[a-z0-9-]+$/);
export const BRANCH_NAME_RE = /^(?![-./])(?!.*(?:\.\.|\/\/|@\{|\/\.))(?!.*(?:[/.]|\.lock)$)[^\s\p{Cc}~^:?*[\\]+$/u;
const branch = z.string().max(MAX_STEP_BASE_CHARS).regex(BRANCH_NAME_RE);
export const reviewTarget = z.strictObject({ branch, expectedCommit: z.string().regex(/^(?:[a-fA-F0-9]{40}|[a-fA-F0-9]{64})$/) });
export const reviewRequest = z.discriminatedUnion("scope", [
  reviewTarget.extend({ scope: z.literal("local") }),
  reviewTarget.extend({ scope: z.literal("remote"), remote: branch, prUrl: z.url().max(REVIEW_PR_URL_MAX_CHARS).optional() }),
]);
const repoPart = z.string().max(REVIEW_PR_ID_MAX_CHARS).regex(/^[\w.-]+$/);
const forgeId = z.string().min(1).max(REVIEW_PR_ID_MAX_CHARS);
export const reviewPr = z.object({
  number: z.int().positive(), state: z.enum(["OPEN", "CLOSED", "MERGED"]), url: z.string().max(REVIEW_PR_URL_MAX_CHARS), id: forgeId,
  headRefOid: reviewTarget.shape.expectedCommit, headRefName: branch, baseRefName: branch,
  headRepositoryOwner: z.object({ login: repoPart }), headRepository: z.object({ name: repoPart, id: forgeId }),
});
export type ReviewPr = z.infer<typeof reviewPr>;
const id = z.number().int().positive();
const takeover = z.strictObject({ fromWorkerId: id, workspaceRevision: id });
export type StartProtection = {
  search?: true;
  turnId?: number;
  review?: z.infer<typeof reviewRequest> | z.infer<typeof reviewTarget>;
  takeover?: z.infer<typeof takeover>;
  slot?: string;
};

/** Null when the worker.start body asks for no design grant or a valid one; otherwise the reason to refuse it. */
export function workerDesignConflict(body: Record<string, unknown>): string | null {
  if (body.design !== true) return null;
  const clash = ["readonly", "review", "node", "graphId", "noOuterSandbox"].some(key => body[key] !== undefined && body[key] !== false);
  return clash ? "--design 只用于可写、保留外层沙箱的独立 Worker，不能与 --readonly、独立审查、--node、--graph 或 --no-outer-sandbox 同用" : null;
}

export type EndProtection = { keepWorktree?: true; requestId?: string };
export type Protection = "review" | "takeover" | "resourceClaims" | "workerSearch";

export function missingProtections(required: Protection[], capabilities?: WorkCapabilities): Protection[] {
  return required.filter(key => capabilities?.version !== 1 || capabilities[key] !== true);
}

export function workerProtections(command: string, body: Record<string, unknown>): Protection[] | string {
  const has = (key: string) => Object.hasOwn(body, key);
  if (command === "worker.show" && has("workspace")) {
    return body.workspace === true && !has("task") && !has("report") ? ["takeover"] : "请单独使用 --workspace";
  }
  if (command === "worker.end" && has("requestId") && !requestId.safeParse(body.requestId).success) return "请核对 --request-id";
  if (command === "worker.end" && has("keepWorktree")) {
    return body.keepWorktree === true && requestId.safeParse(body.requestId).success ? ["takeover"] : "保留目录须同时提供 keepWorktree 和有效请求号";
  }
  if (command !== "worker.start" || !["review", "takeover", "slot", "search"].some(has)) return [];
  if (!requestId.safeParse(body.requestId).success) return "保护请求需要有效的 --request-id";
  if (has("node") || has("graphId")) return "独立保护不能与 --node 或 --graph 同用";
  if (has("review") && has("takeover")) return "审查和接手不能同时使用";
  if ((has("review") || has("takeover")) && (body.noWorktree || body.noOuterSandbox)) return "审查和接手需要独立工作目录和外层沙箱";
  const required: Protection[] = [];
  if (has("search")) {
    if (body.search !== true || has("review") || has("takeover") || has("queue") || body.noOuterSandbox) {
      return "--search 仅可用于保留外层沙箱、立即开工的新普通 Worker";
    }
    required.push("workerSearch");
  }
  if (has("review")) {
    if (body.readonly === false) return "独立审查只能使用只读 Worker";
    if (!reviewRequest.safeParse(body.review).success && !reviewTarget.safeParse(body.review).success) return "请核对审查分支、完整提交号和核验范围";
    required.push("review");
  }
  if (has("takeover")) {
    if (!takeover.safeParse(body.takeover).success) return "请核对 --takeover 和 --workspace-revision";
    required.push("takeover");
  }
  if (has("slot")) {
    if (!slotName.safeParse(body.slot).success) return `--slot 只能用 1～${STEP_SLOT_NAME_MAX_CHARS} 个小写字母、数字或 -`;
    required.push("resourceClaims");
  }
  return required;
}
