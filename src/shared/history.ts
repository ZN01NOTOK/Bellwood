import { z } from "zod";
import {
  HISTORY_SCAN_ROWS, HISTORY_WORK_SCAN_ROWS, HUB_SEARCH_MAX_AROUND, HUB_SEARCH_MAX_KEYWORD_CHARS, HUB_SEARCH_MAX_KEYWORDS,
  HUB_SEARCH_MAX_LIMIT, TASK_GROUP_CURSOR_MAX,
} from "./limits.ts";

export const historyScope = z.enum(["chat", "decisions", "handovers", "work"]);
export const historyGrant = z.array(historyScope).min(1).max(historyScope.options.length)
  .refine(values => new Set(values).size === values.length);
export type HistoryScope = z.infer<typeof historyScope>;

const id = z.int().positive();
const keywords = z.array(z.string().trim().min(1).refine(word => [...word].length <= HUB_SEARCH_MAX_KEYWORD_CHARS))
  .min(1).max(HUB_SEARCH_MAX_KEYWORDS).optional();
const page = {
  limit: id.max(HUB_SEARCH_MAX_LIMIT).optional(),
  cursor: z.string().max(TASK_GROUP_CURSOR_MAX).regex(/^[\w-]+$/).optional(),
  json: z.literal(true).optional(),
};
export const historyQuery = z.discriminatedUnion("scope", [
  z.strictObject({ ...page, scope: z.literal("chat"), keywords, sender: z.enum(["user", "pm"]).optional(),
    before: id.optional(), at: id.optional(), around: z.int().min(0).max(HUB_SEARCH_MAX_AROUND).optional(), outcome: z.literal(true).optional(),
  }).refine(q => q.at ? !q.keywords && !q.sender && !q.before && !(q.outcome && q.around !== undefined) : !q.outcome && q.around === undefined),
  z.strictObject({ ...page, scope: z.literal("decisions"), message: id.optional(),
    state: z.enum(["answered", "closed", "waiting", "unknown"]).optional(),
  }).refine(q => !q.message || !q.state),
  z.strictObject({ ...page, scope: z.literal("handovers"), id: id.optional() }),
  z.strictObject({ ...page, scope: z.literal("work"), keywords, worker: id.optional(), message: id.optional() })
    .refine(q => q.worker ? !q.keywords : !q.message),
]);
export type HistoryQuery = z.infer<typeof historyQuery>;
export const historyUsage = `history chat [关键词…] [--sender user|pm] [--before N] 或 history chat --at N [--around N | --outcome]
  history decisions [--state answered|closed|waiting|unknown | --message N]
  history handovers [--id N]
  history work [关键词… | --worker W [--message M]]
  用任务标题或汇报原文关键词查列表。只知道轮次时，先从列表核对汇报。用结果的 worker 作 W，单查原任务；加 --message M 查原汇报，M 取项目经理收到的汇报消息号 message。
  通用选项：--limit 1～${HUB_SEARCH_MAX_LIMIT}、--json、--cursor <续页码>。保留原参数续查；空页有续页码就继续。
  上下文每侧最多 ${HUB_SEARCH_MAX_AROUND} 条，最多 ${HUB_SEARCH_MAX_KEYWORDS} 个关键词，每个最多 ${HUB_SEARCH_MAX_KEYWORD_CHARS} 字。work 每页最多检查 ${HISTORY_WORK_SCAN_ROWS} 条，其余最多 ${HISTORY_SCAN_ROWS} 条。分段按顺序拼接 fragment 后解析 JSON。`;
