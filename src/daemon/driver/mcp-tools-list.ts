import type { ConnectorToolAnnotations } from "../../shared/readonly-policy.ts";
import type { McpListedTool, McpToolsListPage } from "./mcp-annotations.ts";

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function parseMcpToolsListResult(result: unknown): McpToolsListPage {
  const r = isRecord(result) ? result : {};
  const raw = Array.isArray(r.tools) ? r.tools : [];
  const tools: McpListedTool[] = [];
  for (const t of raw) {
    if (!isRecord(t) || typeof t.name !== "string" || t.name === "") continue;
    const a = isRecord(t.annotations) ? t.annotations : null;
    const annotations: ConnectorToolAnnotations | null =
      a === null
        ? null
        : {
            ...(typeof a.readOnlyHint === "boolean" ? { readOnlyHint: a.readOnlyHint } : {}),
            ...(typeof a.destructiveHint === "boolean" ? { destructiveHint: a.destructiveHint } : {}),
          };
    tools.push({ name: t.name, annotations });
  }
  return { tools, nextCursor: typeof r.nextCursor === "string" && r.nextCursor !== "" ? r.nextCursor : null };
}
