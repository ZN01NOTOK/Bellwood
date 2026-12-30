import { SEARCH_FLAGS, SEARCH_CONTINUE_FLAGS, SEARCH_SCOPES } from "../shared/search-input.ts";
import { checkHubLimitAmount, formatHubLimitViolations } from "../shared/hub-limits.ts";
import { HUB_COMMAND } from "../shared/names.ts";
import { UsageError, allowOnly, idOf, checkGitBashArgs, readGroupArgs, type GroupArgs, type Parsed } from "./options.ts";

export function parseSearchArgs(argv: string[], env: GroupArgs["env"], cwd: string): Parsed {
  checkGitBashArgs(argv, env);
  return parseSearch(readGroupArgs(argv, env, cwd, () => SEARCH_FLAGS));
}

export function parseSearch({ values, positionals }: Pick<GroupArgs, "values" | "positionals">): Parsed {
  allowOnly(values, [...SEARCH_FLAGS], "search");
  const keywords = positionals.slice(1);
  if (values.cursor !== undefined) {
    allowOnly(values, SEARCH_CONTINUE_FLAGS, "search");
    if (keywords.length || !values.cursor) throw new UsageError("--cursor <续页码> 要单独使用");
    return { command: "search", body: { cursor: values.cursor }, textSource: null };
  }
  if (values.after !== undefined && (keywords.length || values.at !== undefined)) {
    throw new UsageError("--after 只用于 --scope user 或 chat 的无关键词浏览");
  }
  if (values.at !== undefined) {
    if (keywords.length > 0) throw new UsageError("--at 不能和关键词同时用");
    if (values.scope !== undefined) throw new UsageError("--at 不能和 --scope 同时用");
    if (values.limit !== undefined) throw new UsageError("--at 不能和 --limit 同时用");
    const match = /^(a)?(\d+)(?:-(\d+))?$/.exec(values.at);
    const at = idOf(match?.[2], "search", "消息");
    const body: Record<string, unknown> = { at };
    if (match?.[1]) body.answer = true;
    if (match?.[3]) {
      const end = idOf(match[3], "search", "消息");
      if (end < at || body.answer || values.around !== undefined) throw new UsageError("区间用 --at 起始消息号-结束消息号，不能加 --around");
      body.end = end;
    }
    if (values.around !== undefined) {
      if (!/^(?:0|[1-9][0-9]*)$/.test(values.around) || !Number.isSafeInteger(Number(values.around))) {
        throw new UsageError("--around 要写非负整数");
      }
      const around = Number(values.around);
      const violation = checkHubLimitAmount("search.around", around);
      if (violation !== null) throw new UsageError(formatHubLimitViolations([violation]));
      body.around = around;
    }
    return { command: "search", body, textSource: null };
  }
  if (values.around !== undefined) throw new UsageError("--around 要配合 --at <消息号> 一起用");
  if (!keywords.length && values.scope !== "user" && values.scope !== "chat") {
    throw new UsageError(`${HUB_COMMAND} search 无关键词浏览仅支持 --scope user 或 chat，也可用 --at <消息号>`);
  }
  const body: Record<string, unknown> = keywords.length ? { keywords } : {};
  if (values.after !== undefined) body.after = idOf(values.after, "search", "--after");
  if (values.scope !== undefined) {
    if (!(SEARCH_SCOPES as readonly string[]).includes(values.scope)) {
      throw new UsageError(`--scope 只能是 ${SEARCH_SCOPES.join("、")}`);
    }
    body.scope = values.scope;
  }
  if (values.limit !== undefined) {
    if (!/^[1-9][0-9]*$/.test(values.limit) || !Number.isSafeInteger(Number(values.limit))) {
      throw new UsageError("--limit 要写正整数");
    }
    const limit = Number(values.limit);
    const violation = checkHubLimitAmount("search.limit", limit);
    if (violation !== null) throw new UsageError(formatHubLimitViolations([violation]));
    body.limit = limit;
  }
  return { command: "search", body, textSource: null };
}
