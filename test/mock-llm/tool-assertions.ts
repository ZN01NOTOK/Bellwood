// Invariant: tool-result parsing and hub-command verification cover all four mock-LLM wire dialects and fail closed on any hub or OS error.
import { DatabaseSync } from "node:sqlite";
import type { AgentVendor } from "../../src/shared/index.ts";
import type {
  ExtractedToolResult,
  HubCallRecord,
  HubToolSuccessSpec,
  MockLlmDialect,
  MockLlmToolCall,
  RecordedLlmRequest,
} from "./types.ts";

const EXIT_CODE_RE = /(?:(?:Process|Command) exited with code|Exit code:?|"exit_code"\s*:|\bexit_code\s*=)\s*(-?\d+)/iu;

const HUB_TOOL_ERROR_PATTERNS: readonly { label: string; pattern: RegExp }[] = [
  { label: "hub error prefix", pattern: /(?:^|[\s"'([])hub[：:]/u },
  { label: "missing hub.json diagnostic", pattern: /未找到同目录下的\s*hub\.json/u },
  { label: "direct pipe diagnostic", pattern: /无法直连\s*HUB_SOCK/u },
  { label: "hub diagnostic internals", pattern: /\bhub\.json\b|\bdirect_pipe\b|\bos_error=\d+/iu },
  { label: "OS permission or missing file error", pattern: /Access is denied|拒绝访问|\bEACCES\b|\bEPERM\b|\bENOENT\b|Permission denied/iu },
  {
    label: "missing command error",
    pattern: /command not found|is not recognized|不是内部或外部命令|The term ['"]?hub['"]? is not recognized/iu,
  },
  {
    label: "non-zero tool exit code",
    pattern: /(?:(?:Process|Command) exited with code|Exit code:?|"exit_code"\s*:|\bexit_code\s*=)\s*(?:-?[1-9]\d*)/iu,
  },
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeNewlines(text: string): string {
  return text.replace(/\r\n/gu, "\n");
}

function flattenToolOutput(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (const item of value) {
      if (typeof item === "string") {
        parts.push(item);
      } else if (isRecord(item)) {
        if (typeof item.text === "string") parts.push(item.text);
        else if (typeof item.output === "string") parts.push(item.output);
        else if (typeof item.content === "string") parts.push(item.content);
        else if (Array.isArray(item.content)) {
          const nested = flattenToolOutput(item.content);
          if (nested !== "") parts.push(nested);
        }
      }
    }
    return parts.join("\n");
  }
  if (isRecord(value)) {
    if (typeof value.output === "string" && !value.error) return value.output;
    if (typeof value.result === "string" && !value.error) return value.result;
    return JSON.stringify(value);
  }
  return "";
}

function parseExitCodeFromText(text: string): number | null {
  const match = EXIT_CODE_RE.exec(text);
  if (!match) return null;
  const parsed = Number(match[1]);
  return Number.isFinite(parsed) ? parsed : null;
}

export function extractToolResults(
  dialect: MockLlmDialect,
  body: unknown,
  requestSeq = 0,
): ExtractedToolResult[] {
  if (!isRecord(body)) return [];
  const results: ExtractedToolResult[] = [];

  if (dialect === "openai-responses") {
    const input = Array.isArray(body.input) ? body.input : [];
    for (const item of input) {
      if (!isRecord(item)) continue;
      if (item.type !== "function_call_output" && item.type !== "custom_tool_call_output") continue;
      const callId = typeof item.call_id === "string" ? item.call_id : "";
      const output = flattenToolOutput(item.output);
      const exitCode = parseExitCodeFromText(output);
      const isError =
        item.is_error === true ||
        item.status === "failed" ||
        (exitCode !== null && exitCode !== 0);
      results.push({ callId, output, isError, exitCode, dialect, requestSeq });
    }
    return results;
  }

  if (dialect === "anthropic-messages") {
    const messages = Array.isArray(body.messages) ? body.messages : [];
    for (const msg of messages) {
      if (!isRecord(msg) || msg.role !== "user" || !Array.isArray(msg.content)) continue;
      for (const block of msg.content) {
        if (!isRecord(block) || block.type !== "tool_result") continue;
        const callId = typeof block.tool_use_id === "string" ? block.tool_use_id : "";
        const output = flattenToolOutput(block.content);
        const exitCode = parseExitCodeFromText(output);
        const isError = block.is_error === true || (exitCode !== null && exitCode !== 0);
        results.push({ callId, output, isError, exitCode, dialect, requestSeq });
      }
    }
    return results;
  }

  if (dialect === "openai-chat-completions") {
    const messages = Array.isArray(body.messages) ? body.messages : [];
    for (const msg of messages) {
      if (!isRecord(msg) || msg.role !== "tool") continue;
      const callId = typeof msg.tool_call_id === "string" ? msg.tool_call_id : "";
      const output = flattenToolOutput(msg.content);
      const exitCode = parseExitCodeFromText(output);
      const isError = exitCode !== null && exitCode !== 0;
      results.push({ callId, output, isError, exitCode, dialect, requestSeq });
    }
    return results;
  }

  const contents = Array.isArray(body.contents) ? body.contents : [];
  for (const entry of contents) {
    if (!isRecord(entry) || !Array.isArray(entry.parts)) continue;
    for (const part of entry.parts) {
      if (!isRecord(part) || !isRecord(part.functionResponse)) continue;
      const fr = part.functionResponse;
      const name = typeof fr.name === "string" ? fr.name : "";
      const callId = typeof fr.id === "string" && fr.id !== "" ? fr.id : name;
      const response = fr.response;
      const output = flattenToolOutput(response);
      let exitCode: number | null = null;
      let hasResponseError = false;
      if (isRecord(response)) {
        if (typeof response.exitCode === "number") exitCode = response.exitCode;
        else if (typeof response.exit_code === "number") exitCode = response.exit_code;
        hasResponseError = Boolean(response.error);
      }
      if (exitCode === null) exitCode = parseExitCodeFromText(output);
      const isError = hasResponseError || (exitCode !== null && exitCode !== 0);
      results.push({
        callId,
        ...(name !== "" ? { name } : {}),
        output,
        isError,
        exitCode,
        dialect,
        requestSeq,
      });
    }
  }
  return results;
}

function extractToolResultsFromRequests(
  requests: readonly RecordedLlmRequest[],
): ExtractedToolResult[] {
  const out: ExtractedToolResult[] = [];
  for (const req of requests) {
    if (req.dialect === "unknown") continue;
    out.push(...extractToolResults(req.dialect, req.body, req.seq));
  }
  return out;
}

export function findLatestToolResult(
  requests: readonly RecordedLlmRequest[],
  callId: string,
): ExtractedToolResult | null {
  for (let i = requests.length - 1; i >= 0; i--) {
    const req = requests[i]!;
    if (req.dialect === "unknown") continue;
    const found = extractToolResults(req.dialect, req.body, req.seq);
    for (let j = found.length - 1; j >= 0; j--) {
      const entry = found[j]!;
      if (entry.callId === callId || entry.name === callId) return entry;
    }
  }
  return null;
}

function schemaPropertyKeys(schema: unknown): string[] {
  if (!isRecord(schema) || !isRecord(schema.properties)) return [];
  return Object.keys(schema.properties);
}

export function extractObservedToolSchemas(
  dialect: RecordedLlmRequest["dialect"],
  body: unknown,
): Map<string, readonly string[]> {
  const map = new Map<string, readonly string[]>();
  if (!isRecord(body) || !Array.isArray(body.tools)) return map;
  for (const tool of body.tools) {
    if (!isRecord(tool)) continue;
    if (dialect === "gemini-generate-content" && Array.isArray(tool.functionDeclarations)) {
      for (const decl of tool.functionDeclarations) {
        if (isRecord(decl) && typeof decl.name === "string" && decl.name !== "") {
          map.set(decl.name, schemaPropertyKeys(decl.parameters ?? decl.parametersJsonSchema));
        }
      }
      continue;
    }
    if (isRecord(tool.function) && typeof tool.function.name === "string" && tool.function.name !== "") {
      map.set(tool.function.name, schemaPropertyKeys(tool.function.parameters));
      continue;
    }
    if (typeof tool.name === "string" && tool.name !== "") {
      map.set(tool.name, schemaPropertyKeys(tool.input_schema ?? tool.parameters));
    }
  }
  return map;
}

export function extractObservedToolNames(req: RecordedLlmRequest): string[] {
  return [...extractObservedToolSchemas(req.dialect, req.body).keys()].sort();
}

function pickParamKey(
  schemaKeys: readonly string[] | undefined,
  preferred: readonly string[],
  fallback: string,
): string {
  if (schemaKeys && schemaKeys.length > 0) {
    for (const candidate of preferred) {
      if (schemaKeys.includes(candidate)) return candidate;
    }
  }
  return fallback;
}

export function buildShellToolCall(
  vendor: AgentVendor,
  command: string,
  observedToolNames?: readonly string[],
  options?: {
    id?: string;
    toolSchemas?: ReadonlyMap<string, readonly string[]>;
    platform?: NodeJS.Platform;
    waitMsBeforeAsync?: number;
    notificationTimeoutSeconds?: number;
    toolSummary?: string;
  },
): MockLlmToolCall {
  const names = observedToolNames ?? (options?.toolSchemas ? [...options.toolSchemas.keys()] : []);
  const has = (name: string) => names.includes(name);
  const platform = options?.platform ?? process.platform;
  const schemas = options?.toolSchemas;
  const withId = (name: string, args: Record<string, unknown>): MockLlmToolCall => ({
    ...(options?.id !== undefined ? { id: options.id } : {}),
    name,
    arguments: args,
  });

  switch (vendor) {
    case "codex": {
      if (has("exec_command") || names.length === 0) {
        const key = pickParamKey(schemas?.get("exec_command"), ["cmd", "command"], "cmd");
        return withId("exec_command", { [key]: command });
      }
      if (has("shell_command")) {
        const key = pickParamKey(schemas?.get("shell_command"), ["command", "cmd"], "command");
        return withId("shell_command", { [key]: command });
      }
      if (has("shell")) return withId("shell", { command: [command] });
      return withId("exec_command", { cmd: command });
    }
    case "claude": {
      const name = has("Bash") ? "Bash" : has("bash") ? "bash" : "Bash";
      const key = pickParamKey(schemas?.get(name), ["command", "cmd"], "command");
      return withId(name, { [key]: command });
    }
    case "pi": {
      const name = has("powershell")
        ? "powershell"
        : has("bash")
          ? "bash"
          : platform === "win32"
            ? "powershell"
            : "bash";
      const key = pickParamKey(schemas?.get(name), ["command", "cmd"], "command");
      return withId(name, { [key]: command });
    }
    case "deepseek": {
      const name = has("pwsh")
        ? "pwsh"
        : has("bash")
          ? "bash"
          : platform === "win32"
            ? "pwsh"
            : "bash";
      const schemaKeys = schemas?.get(name);
      const key = pickParamKey(schemaKeys, ["command", "cmd", "script"], "command");
      const args: Record<string, unknown> = { [key]: command };
      if (!schemaKeys || schemaKeys.length === 0 || schemaKeys.includes("description")) {
        args.description = "Run hub command";
      }
      return withId(name, args);
    }
    case "opencode": {
      const name = has("bash") ? "bash" : has("shell") ? "shell" : "bash";
      const schemaKeys = schemas?.get(name);
      const key = pickParamKey(schemaKeys, ["command", "cmd"], "command");
      const args: Record<string, unknown> = { [key]: command };
      if (schemaKeys?.includes("description")) args.description = "Run hub command";
      return withId(name, args);
    }
    case "kimi": {
      const name = has("Shell") ? "Shell" : has("Bash") ? "Bash" : has("bash") ? "bash" : "Bash";
      const key = pickParamKey(schemas?.get(name), ["command", "cmd"], "command");
      return withId(name, { [key]: command });
    }
    case "agy": {
      const name = "run_command";
      const schemaKeys = schemas?.get(name);
      const key = pickParamKey(schemaKeys, ["CommandLine", "command"], "CommandLine");
      const args: Record<string, unknown> = {
        [key]: command,
        WaitMsBeforeAsync: options?.waitMsBeforeAsync ?? 5000,
      };
      if (!schemaKeys || schemaKeys.length === 0 || schemaKeys.includes("toolSummary")) {
        args.toolSummary = options?.toolSummary ?? "Run command";
      }
      if (options?.notificationTimeoutSeconds !== undefined) {
        args.NotificationTimeoutSeconds = options.notificationTimeoutSeconds;
      }
      return withId(name, args);
    }
    case "cursor": {
      const name = has("Shell") ? "Shell" : "Shell";
      return withId(name, { command });
    }
  }
}

export function readHubCallRows(
  dbPath: string,
  filter?: { sessionId?: number; command?: string },
): HubCallRecord[] {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter?.sessionId !== undefined) {
      clauses.push("session_id = ?");
      params.push(filter.sessionId);
    }
    if (filter?.command !== undefined) {
      clauses.push("command = ?");
      params.push(filter.command);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const sql = `SELECT id, session_id, command, args, ok, error_code, result, created_at FROM hub_calls ${where} ORDER BY id ASC`;
    return db.prepare(sql).all(...params) as unknown as HubCallRecord[];
  } finally {
    db.close();
  }
}

export function expectHubToolSucceeded(
  requests: readonly RecordedLlmRequest[],
  spec: HubToolSuccessSpec,
): { readonly result: ExtractedToolResult; readonly hubCall: HubCallRecord | null } {
  const result = findLatestToolResult(requests, spec.callId);
  if (result === null) {
    const seen = extractToolResultsFromRequests(requests).map((r) => r.callId || r.name || "<unnamed>");
    throw new Error(
      `Expected tool result for callId="${spec.callId}" in mock LLM requests, but none was recorded (observed: [${seen.join(", ")}])`,
    );
  }
  if (result.isError) {
    throw new Error(
      `Tool call "${spec.callId}" reported an error (exitCode=${String(result.exitCode)}): ${result.output}`,
    );
  }
  if (result.exitCode !== null && result.exitCode !== 0) {
    throw new Error(`Tool call "${spec.callId}" exited with non-zero code ${result.exitCode}: ${result.output}`);
  }
  if (result.output.trim() === "") {
    throw new Error(`Tool call "${spec.callId}" returned empty output`);
  }

  for (const { label, pattern } of HUB_TOOL_ERROR_PATTERNS) {
    if (pattern.test(result.output)) {
      throw new Error(`Tool call "${spec.callId}" output matched forbidden ${label} (${pattern}):\n${result.output}`);
    }
  }
  for (const forbidden of spec.forbiddenSubstrings ?? []) {
    if (result.output.includes(forbidden)) {
      throw new Error(`Tool call "${spec.callId}" output contained forbidden substring ${JSON.stringify(forbidden)}:\n${result.output}`);
    }
  }

  const normalizedOutput = normalizeNewlines(result.output);
  for (const expected of spec.expectedSubstrings ?? []) {
    if (!normalizedOutput.includes(normalizeNewlines(expected))) {
      throw new Error(
        `Tool call "${spec.callId}" output did not contain expected substring ${JSON.stringify(expected)}.\nActual output:\n${result.output}`,
      );
    }
  }

  let hubCall: HubCallRecord | null = null;
  if (spec.dbPath !== undefined && spec.expectedCommand !== undefined) {
    const rows = readHubCallRows(spec.dbPath, {
      ...(spec.sessionId !== undefined ? { sessionId: spec.sessionId } : {}),
      command: spec.expectedCommand,
    });
    const latest = rows.at(-1) ?? null;
    if (latest === null) {
      throw new Error(
        `SQLite hub_calls had no row for command="${spec.expectedCommand}"${spec.sessionId !== undefined ? ` session_id=${spec.sessionId}` : ""}`,
      );
    }
    if (latest.ok !== 1 || latest.error_code !== null) {
      throw new Error(
        `SQLite hub_calls row #${latest.id} for command="${spec.expectedCommand}" failed: ok=${latest.ok} error_code=${String(latest.error_code)} result=${latest.result}`,
      );
    }
    if (spec.matchDbResult !== false) {
      const expectedLedgerText = normalizeNewlines(latest.result)
        .replace(/…（截断，原长\s*\d+\s*字节）$/u, "")
        .trim();
      if (expectedLedgerText !== "" && !normalizedOutput.includes(expectedLedgerText)) {
        throw new Error(
          `Tool call "${spec.callId}" output did not include ledger hub_calls.result for command="${spec.expectedCommand}".\nExpected ledger text:\n${expectedLedgerText}\nActual tool output:\n${result.output}`,
        );
      }
    }
    hubCall = latest;
  }

  return { result, hubCall };
}
