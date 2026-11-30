import { connectorRuleMatches, evaluateReadonlyMcpTool, READONLY_MCP_MAX_TOOLS_PER_SERVER, type ConnectorToolAnnotations, type ReadonlyPolicy } from "../../shared/index.ts";

export const MCP_STATUS_TIMEOUT_MS = 5000;
export const READONLY_DENY_MESSAGE = "这次是只读 Worker：只能读、搜、查，这个工具可能会改东西，被系统拒绝了。换别的办法，或者把结论写进汇报。";

// claude rewrites server names in tool names: chars outside [A-Za-z0-9_-] become _.
export function normalizeMcpServerName(name: string): string {
  return name.replace(/[^a-zA-Z0-9_-]/g, "_");
}

// Server names may contain __, so split on mcp_server when it is present.
export function mcpToolNameParts(toolName: string, mcpServer: string | undefined): { server: string; tool: string } | null {
  const prefix = "mcp__";
  if (!toolName.startsWith(prefix)) return null;
  const rest = toolName.slice(prefix.length);
  if (mcpServer !== undefined && mcpServer !== "") {
    const server = normalizeMcpServerName(mcpServer);
    if (rest.startsWith(`${server}__`) && rest.length > server.length + 2) return { server, tool: rest.slice(server.length + 2) };
  }
  const cut = rest.indexOf("__");
  if (cut <= 0 || cut + 2 >= rest.length) return null;
  return { server: rest.slice(0, cut), tool: rest.slice(cut + 2) };
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

interface StatusTool {
  server: string;
  tool: string;
  annotations: ConnectorToolAnnotations | null;
}

export function toolsFromMcpStatus(body: unknown): Map<string, StatusTool | null> {
  const table = new Map<string, StatusTool | null>();
  const servers = isRecord(body) && Array.isArray(body.mcpServers) ? body.mcpServers : [];
  const prefixes = new Map<string, string>();
  const ambiguous = new Set<string>();
  for (const server of servers) {
    if (!isRecord(server) || typeof server.name !== "string") continue;
    const prefix = normalizeMcpServerName(server.name);
    if (prefixes.has(prefix) && prefixes.get(prefix) !== server.name) ambiguous.add(prefix);
    prefixes.set(prefix, server.name);
  }
  for (const server of servers) {
    if (!isRecord(server) || typeof server.name !== "string" || !Array.isArray(server.tools)) continue;
    const serverName = normalizeMcpServerName(server.name);
    for (const tool of server.tools.slice(0, READONLY_MCP_MAX_TOOLS_PER_SERVER)) {
      if (!isRecord(tool) || typeof tool.name !== "string") continue;
      const ann = tool.annotations;
      let value: ConnectorToolAnnotations | null = null;
      if (isRecord(ann)) {
        value = {};
        if (typeof ann.readOnly === "boolean") value.readOnlyHint = ann.readOnly;
        if (typeof ann.destructive === "boolean") value.destructiveHint = ann.destructive;
      }
      const key = `mcp__${serverName}__${tool.name}`;
      table.set(key, ambiguous.has(serverName) || table.has(key) ? null : { server: server.name, tool: tool.name, annotations: value });
    }
  }
  return table;
}

interface Waiting {
  requestId: string;
  toolName: string;
  input: unknown;
  server: string;
  tool: string;
  rawServer?: string;
}

export class ClaudeReadonlyGate {
  readonly #policy: ReadonlyPolicy;
  readonly #write: (line: string) => void;
  #catalog = new Map<string, StatusTool | null>();
  #waiting: Waiting[] = [];
  #statusRequestId: string | null = null;
  #timer: NodeJS.Timeout | null = null;
  #seq = 0;
  #disposed = false;

  constructor(policy: ReadonlyPolicy, write: (line: string) => void) {
    this.#policy = policy;
    this.#write = write;
  }

  onControlRequest(obj: Record<string, unknown>): boolean {
    const request = obj.request;
    if (!isRecord(request) || request.subtype !== "can_use_tool") return false;
    if (typeof obj.request_id !== "string" || obj.request_id === "" || typeof request.tool_name !== "string") return false;
    const requestId = obj.request_id;
    const toolName = request.tool_name;
    const input = request.input ?? {};
    const parts = mcpToolNameParts(toolName, typeof request.mcp_server === "string" ? request.mcp_server : undefined);
    if (parts === null) {
      this.#reply(requestId, input, false);
      return true;
    }
    const rawServer = typeof request.mcp_server === "string" && request.mcp_server !== parts.server ? request.mcp_server : undefined;
    const waiting = { requestId, toolName, input, ...parts, rawServer };
    if (this.#catalog.has(toolName)) this.#reply(requestId, input, this.#allowed(waiting));
    else {
      this.#waiting.push(waiting);
      this.#askStatus();
    }
    return true;
  }

  onControlResponse(obj: Record<string, unknown>): boolean {
    const response = obj.response;
    if (!isRecord(response) || this.#statusRequestId === null || response.request_id !== this.#statusRequestId) return false;
    if (response.subtype === "success") this.#catalog = toolsFromMcpStatus(response.response);
    this.#finishStatus();
    return true;
  }

  dispose(): void {
    this.#disposed = true;
    this.#waiting = [];
    this.#statusRequestId = null;
    this.#clearTimer();
  }

  #askStatus(): void {
    if (this.#statusRequestId !== null || this.#disposed) return;
    const requestId = `readonly-mcp-status-${++this.#seq}`;
    this.#statusRequestId = requestId;
    this.#write(JSON.stringify({ type: "control_request", request_id: requestId, request: { subtype: "mcp_status" } }));
    this.#timer = setTimeout(() => {
      this.#timer = null;
      this.#finishStatus();
    }, MCP_STATUS_TIMEOUT_MS);
  }

  #finishStatus(): void {
    this.#statusRequestId = null;
    this.#clearTimer();
    const waiting = this.#waiting;
    this.#waiting = [];
    for (const w of waiting) this.#reply(w.requestId, w.input, this.#allowed(w));
  }

  #allowed({ server, rawServer, tool, toolName }: Waiting): boolean {
    const entry = this.#catalog.get(toolName);
    if (!entry || normalizeMcpServerName(entry.server) !== server || entry.tool !== tool || (rawServer && rawServer !== entry.server)) return false;
    if (this.#policy.connectors.deny.some((rule) => connectorRuleMatches(rule, server, tool))) return false;
    return evaluateReadonlyMcpTool(this.#policy, entry.server, tool, { wireAnnotations: entry.annotations, inspected: true }).allowed;
  }

  #clearTimer(): void {
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
  }

  #reply(requestId: string, input: unknown, allow: boolean): void {
    if (this.#disposed) return;
    const body = allow ? { behavior: "allow", updatedInput: input } : { behavior: "deny", message: READONLY_DENY_MESSAGE };
    this.#write(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: requestId, response: body } }));
  }
}
