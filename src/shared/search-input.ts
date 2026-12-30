import { HUB_SEARCH_CURSOR_LENGTH } from "./limits.ts";

export const SEARCH_SCOPES = ["all", "user", "chat", "workers"] as const;

const id = { type: "integer", minimum: 1 };
const limit = { type: "integer" };
const continuation = { cursor: { type: "string", maxLength: HUB_SEARCH_CURSOR_LENGTH } };
export const SEARCH_CONTINUE_FLAGS = Object.keys(continuation) as (keyof typeof continuation)[];
export const SEARCH_FLAGS = ["scope", "limit", "at", "around", "after", ...SEARCH_CONTINUE_FLAGS] as const;

function form(required: string[], properties: Record<string, object>) {
  return { type: "object", additionalProperties: false, required, properties };
}

export const searchBodySchema = {
  oneOf: [
    form(["keywords"], { keywords: { type: "array", items: { type: "string" } }, scope: { type: "string", enum: SEARCH_SCOPES }, limit }),
    form(["at"], { at: id, around: { type: "integer" }, answer: { const: true } }),
    form(["at", "end"], { at: id, end: id }),
    form(["scope"], { scope: { type: "string", enum: ["user", "chat"] }, after: id, limit }),
    form(SEARCH_CONTINUE_FLAGS, continuation),
  ],
};
