import { parseArgs } from "node:util";
import { historyQuery, historyUsage } from "../shared/history.ts";
import { UsageError, type Parsed } from "./args.ts";
import { HISTORY_NUMBER_FLAGS, HISTORY_OPTIONS } from "./registry.ts";

export function parseHistory(argv: string[]): Parsed {
  try {
    const { values, tokens, positionals: [scope, ...keywords] } = parseArgs({ args: argv, options: HISTORY_OPTIONS, tokens: true, allowPositionals: true });
    if (tokens.filter(t => t.kind === "option").length !== Object.keys(values).length) throw new UsageError(historyUsage);
    const body: Record<string, unknown> = { scope, ...values };
    for (const key of HISTORY_NUMBER_FLAGS) {
      if (body[key] === undefined) continue;
      if (!/^\d+$/.test(String(body[key]))) throw new UsageError(historyUsage);
      body[key] = Number(body[key]);
    }
    if (keywords.length) body.keywords = keywords;
    return { command: "history", body: historyQuery.parse(body), textSource: null };
  } catch {
    throw new UsageError(historyUsage);
  }
}
