// Invariant: normalized snapshots strip volatile paths, ports, UUIDs, and timestamps and stay bounded by MOCK_LLM_SNAPSHOT_MAX_BYTES.
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import type { DriverEvent } from "../../src/shared/index.ts";
import { MOCK_LLM_SNAPSHOT_MAX_BYTES } from "./limits.ts";
import type {
  CodexProtocolContract,
  CodexProtocolFieldRule,
  SchemaDriftIssue,
  JsonSchemaTreeDiff,
  NormalizedDriverEvent,
  NormalizedModelContext,
  RecordedLlmRequest,
  SchemaDriftEvaluation,
  SchemaDriftOptions,
} from "./types.ts";

const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/giu;
const ISO_TS_RE = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})\b/gu;
const LOOPBACK_PORT_RE = /((?:https?:\/\/)?(?:127\.0\.0\.1|localhost)):\d+\b/giu;

const VOLATILE_EVENT_KEYS = new Set([
  "at",
  "uuid",
  "durationMs",
  "messageIds",
  "vendorSessionId",
  "pid",
  "toolUseId",
  "parentToolUseId",
  "requestId",
  "stepId",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (isRecord(value)) {
    const entries = Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableJson(value[k])}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value);
}

function truncateUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const buf = Buffer.from(text, "utf8");
  let end = Math.max(0, maxBytes);
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
  return `${buf.subarray(0, end).toString("utf8")}...<truncated>`;
}

export function normalizeVolatileText(
  text: string,
  replacements?: Readonly<Record<string, string>>,
): string {
  let out = text;
  if (replacements) {
    const pairs = Object.entries(replacements).sort((a, b) => b[0].length - a[0].length);
    for (const [needle, token] of pairs) {
      if (needle !== "") out = out.split(needle).join(token);
    }
  }
  out = out.replace(UUID_RE, "<UUID>");
  out = out.replace(ISO_TS_RE, "<TIMESTAMP>");
  out = out.replace(LOOPBACK_PORT_RE, "$1:<PORT>");
  return out;
}

function flattenContent(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  const parts: string[] = [];
  for (const item of value) {
    if (typeof item === "string") {
      parts.push(item);
    } else if (isRecord(item)) {
      if (typeof item.text === "string") parts.push(item.text);
      else if (typeof item.content === "string") parts.push(item.content);
      else if (item.type === "tool_use" && typeof item.name === "string") parts.push(`[tool:${item.name}]`);
      else if (isRecord(item.functionCall) && typeof item.functionCall.name === "string") parts.push(`[tool:${item.functionCall.name}]`);
    }
  }
  return parts.join("\n");
}

function extractToolNames(dialect: RecordedLlmRequest["dialect"], tools: unknown): string[] {
  if (!Array.isArray(tools)) return [];
  const names = new Set<string>();
  for (const t of tools) {
    if (!isRecord(t)) continue;
    if (dialect === "gemini-generate-content" && Array.isArray(t.functionDeclarations)) {
      for (const decl of t.functionDeclarations) {
        if (isRecord(decl) && typeof decl.name === "string" && decl.name !== "") names.add(decl.name);
      }
      continue;
    }
    if (isRecord(t.function) && typeof t.function.name === "string" && t.function.name !== "") {
      names.add(t.function.name);
      continue;
    }
    if (typeof t.name === "string" && t.name !== "") {
      names.add(t.name);
    } else if (typeof t.type === "string" && t.type !== "") {
      names.add(t.type);
    }
  }
  return [...names].sort();
}

export function normalizeModelContext(
  request: RecordedLlmRequest,
  options?: { replacements?: Readonly<Record<string, string>> },
): NormalizedModelContext {
  const norm = (s: string) => normalizeVolatileText(s, options?.replacements);
  if (!isRecord(request.body)) {
    return { dialect: request.dialect, model: null, system: "", toolNames: [], messages: [] };
  }
  const body = request.body;
  let model: string | null = typeof body.model === "string" && body.model.trim() !== "" ? body.model : null;
  let systemRaw = "";
  const messages: { role: string; text: string }[] = [];

  if (request.dialect === "anthropic-messages") {
    systemRaw = flattenContent(body.system);
    if (Array.isArray(body.messages)) {
      for (const m of body.messages) {
        if (!isRecord(m)) continue;
        messages.push({ role: typeof m.role === "string" ? m.role : "unknown", text: norm(flattenContent(m.content)) });
      }
    }
  } else if (request.dialect === "openai-responses") {
    systemRaw = typeof body.instructions === "string" ? body.instructions : "";
    if (Array.isArray(body.input)) {
      for (const item of body.input) {
        if (!isRecord(item)) continue;
        const role = typeof item.role === "string" ? item.role : typeof item.type === "string" ? item.type : "unknown";
        const text =
          flattenContent(item.content) ||
          (typeof item.output === "string" ? item.output : "") ||
          (typeof item.arguments === "string" ? item.arguments : "");
        messages.push({ role, text: norm(text) });
      }
    }
  } else if (request.dialect === "openai-chat-completions") {
    const sysParts: string[] = [];
    if (Array.isArray(body.messages)) {
      for (const m of body.messages) {
        if (!isRecord(m)) continue;
        const role = typeof m.role === "string" ? m.role : "unknown";
        const text = flattenContent(m.content);
        if (role === "system" || role === "developer") sysParts.push(text);
        else messages.push({ role, text: norm(text) });
      }
    }
    systemRaw = sysParts.join("\n");
  } else if (request.dialect === "gemini-generate-content") {
    if (model === null) {
      const m = /\/models\/([^/:?]+):/u.exec(request.path);
      model = m?.[1] ?? null;
    }
    const sysObj = isRecord(body.systemInstruction)
      ? body.systemInstruction
      : isRecord(body.system_instruction)
        ? body.system_instruction
        : null;
    systemRaw = sysObj ? flattenContent(sysObj.parts) : "";
    if (Array.isArray(body.contents)) {
      for (const entry of body.contents) {
        if (!isRecord(entry)) continue;
        messages.push({
          role: typeof entry.role === "string" ? entry.role : "user",
          text: norm(flattenContent(entry.parts)),
        });
      }
    }
  }

  let system = norm(systemRaw);
  const toolNames = extractToolNames(request.dialect, body.tools);
  const perFieldCap = Math.floor(MOCK_LLM_SNAPSHOT_MAX_BYTES / 2);
  system = truncateUtf8(system, perFieldCap);

  const boundedMessages: { role: string; text: string }[] = [];
  let usedBytes = Buffer.byteLength(system, "utf8");
  for (const msg of messages) {
    const remaining = MOCK_LLM_SNAPSHOT_MAX_BYTES - usedBytes;
    if (remaining <= 0) break;
    const text = truncateUtf8(msg.text, Math.min(remaining, perFieldCap));
    usedBytes += Buffer.byteLength(text, "utf8") + msg.role.length + 16;
    boundedMessages.push({ role: msg.role, text });
  }

  return {
    dialect: request.dialect,
    model,
    system,
    toolNames,
    messages: boundedMessages,
  };
}

function normalizeEventValue(value: unknown, replacements?: Readonly<Record<string, string>>): unknown {
  if (typeof value === "string") return normalizeVolatileText(value, replacements);
  if (Array.isArray(value)) return value.map((item) => normalizeEventValue(item, replacements));
  if (!isRecord(value)) return value;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) {
    if (VOLATILE_EVENT_KEYS.has(key)) continue;
    out[key] = normalizeEventValue(value[key], replacements);
  }
  return out;
}

export function normalizeDriverEvents(
  events: readonly DriverEvent[],
  options?: { replacements?: Readonly<Record<string, string>> },
): readonly NormalizedDriverEvent[] {
  const out: NormalizedDriverEvent[] = [];
  let totalBytes = 0;
  for (const event of events) {
    const record = event as unknown as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    const semantic: Record<string, unknown> = {};
    for (const key of keys) {
      if (key === "type" || VOLATILE_EVENT_KEYS.has(key)) continue;
      semantic[key] = normalizeEventValue(record[key], options?.replacements);
    }
    const summary = truncateUtf8(stableJson(semantic), Math.max(256, MOCK_LLM_SNAPSHOT_MAX_BYTES - totalBytes));
    totalBytes += Buffer.byteLength(summary, "utf8") + event.type.length + 32;
    out.push({ type: event.type, keys, summary });
    if (totalBytes >= MOCK_LLM_SNAPSHOT_MAX_BYTES) break;
  }
  return out;
}

function collectJsonFiles(rootDir: string, currentDir = rootDir): Map<string, string> {
  const files = new Map<string, string>();
  for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
    const full = join(currentDir, entry.name);
    if (entry.isDirectory()) {
      for (const [rel, abs] of collectJsonFiles(rootDir, full)) files.set(rel, abs);
    } else if (entry.isFile() && entry.name.endsWith(".json")) {
      const rel = relative(rootDir, full).split("\\").join("/");
      files.set(rel, full);
    }
  }
  return files;
}

function canonicalJsonFile(filePath: string): string {
  const raw = readFileSync(filePath, "utf8");
  try {
    return stableJson(JSON.parse(raw));
  } catch {
    return raw.trim();
  }
}

export function diffJsonSchemaTrees(baselineDir: string, currentDir: string): JsonSchemaTreeDiff {
  const baseFiles = collectJsonFiles(baselineDir);
  const currFiles = collectJsonFiles(currentDir);
  const added: string[] = [];
  const removed: string[] = [];
  const changed: string[] = [];

  for (const rel of currFiles.keys()) {
    if (!baseFiles.has(rel)) added.push(rel);
  }
  for (const [rel, basePath] of baseFiles) {
    const currPath = currFiles.get(rel);
    if (currPath === undefined) {
      removed.push(rel);
    } else if (canonicalJsonFile(basePath) !== canonicalJsonFile(currPath)) {
      changed.push(rel);
    }
  }

  return {
    added: added.sort(),
    removed: removed.sort(),
    changed: changed.sort(),
  };
}

type Schema = Record<string, unknown>;

function asSchema(value: unknown): Schema {
  if (value === true) return {};
  if (value === false) return { enum: [] };
  if (!isRecord(value)) throw new Error("invalid schema");
  return value;
}

function resolveRef(root: Schema, schema: Schema): Schema {
  const seen = new Set<Schema>();
  while (typeof schema.$ref === "string" || Array.isArray(schema.allOf) && schema.allOf.length === 1 && Object.keys(schema).every(key => ["allOf", "description", "title", "default"].includes(key))) {
    if (seen.has(schema)) throw new Error("cyclic schema reference");
    if (typeof schema.$ref !== "string") {
      seen.add(schema);
      schema = asSchema((schema.allOf as unknown[])[0]);
      continue;
    }
    if (!schema.$ref.startsWith("#/")) throw new Error("invalid reference: " + schema.$ref);
    seen.add(schema);
    let result: unknown = root;
    for (const part of schema.$ref.slice(2).split("/")) {
      result = isRecord(result) ? result[part.replaceAll("~1", "/").replaceAll("~0", "~")] : undefined;
    }
    schema = asSchema(result);
  }
  return schema;
}

function variants(root: Schema, input: Schema, active = new Set<Schema>()): Schema[] {
  const node = resolveRef(root, input);
  if (active.has(node)) throw new Error("cyclic schema union");
  const parts = node.anyOf ?? node.oneOf ?? node.allOf;
  if (!Array.isArray(parts)) return [node];
  const next = new Set(active).add(node);
  return [node, ...parts.flatMap(part => variants(root, asSchema(part), next))];
}

function properties(schema: Schema): Schema {
  return isRecord(schema.properties) ? schema.properties : {};
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : value === undefined ? [] : [value];
}

function typesOf(nodes: Schema[]): unknown[] {
  return nodes.flatMap(node => list(node.type));
}

function fields(root: Schema, start: Schema, path: string): Schema[] {
  let nodes = variants(root, start);
  for (const segment of path.split(".")) {
    const [name, tag] = segment.replace(/\]$/, "").split("[");
    nodes = nodes.flatMap(node => {
      const field = properties(node)[name!];
      return field === undefined ? [] : variants(root, asSchema(field));
    });
    if (tag !== undefined) nodes = nodes.filter(node => list(asSchema(properties(node).type ?? {}).enum).includes(tag));
  }
  return nodes;
}

function checkFields(base: Schema, curr: Schema, before: Schema, after: Schema, rules: readonly CodexProtocolFieldRule[]): string[] {
  const errors: string[] = [];
  for (const rule of rules) {
    const previous = fields(base, before, rule.path);
    const next = fields(curr, after, rule.path);
    if (!previous.length || !next.length) errors.push(rule.path + ": missing field");
    const oldTypes = typesOf(previous);
    const newTypes = typesOf(next);
    if (newTypes.length && (!oldTypes.length || oldTypes.some(type => !newTypes.includes(type)))) errors.push(rule.path + ": narrowed type");
    for (const value of rule.requiredEnumValues ?? []) {
      if (!next.some(node => list(node.enum).includes(value))) errors.push(rule.path + ": missing " + value);
    }
  }
  return errors;
}

function compareOutbound(base: Schema, curr: Schema, oldInput: Schema, newInput: Schema, path: string, active = new Map<Schema, Set<Schema>>()): string | undefined {
  const before = resolveRef(base, oldInput);
  const after = resolveRef(curr, newInput);
  if (active.get(before)?.has(after)) return;
  const visited = new Map(active).set(before, new Set(active.get(before)).add(after));
  const compare = (oldNode: unknown, newNode: unknown, key: string) =>
    compareOutbound(base, curr, asSchema(oldNode), asSchema(newNode), key, visited);
  const newTypes = list(after.type);
  const oldTypes = list(before.type);
  if (newTypes.length && (!oldTypes.length || oldTypes.some(type => !newTypes.includes(type)))) return path + ": narrowed type";
  if (Array.isArray(after.enum) && (!Array.isArray(before.enum) || before.enum.some(value => !list(after.enum).includes(value)))) return path + ": narrowed enum";
  for (const key of list(after.required)) {
    if (!list(before.required).includes(key)) return path + "." + key + ": newly required";
  }
  for (const [key, field] of Object.entries(properties(before))) {
    const target = properties(after)[key];
    if (target === undefined) return path + "." + key + ": removed";
    const issue = compare(field, target, path + "." + key);
    if (issue) return issue;
  }
  if (after.additionalProperties !== undefined) {
    const issue = compare(before.additionalProperties ?? true, after.additionalProperties, path + ".*");
    if (issue) return issue;
  }
  if (after.items !== undefined) {
    const issue = compare(before.items ?? true, after.items, path + "[]");
    if (issue) return issue;
  }
  const previous = before.anyOf ?? before.oneOf;
  const next = after.anyOf ?? after.oneOf;
  if (Array.isArray(previous) || Array.isArray(next)) {
    for (const branch of Array.isArray(previous) ? previous : [before]) {
      const options = Array.isArray(next) ? next : [after];
      const issues = options.map(option => compare(branch, option, path));
      if (!issues.includes(undefined)) return issues[0] ?? path + ": removed union variant";
    }
  }
}

function methodSchema(root: Schema, method: string): Schema {
  const found = variants(root, root).find(node => list(asSchema(properties(node).method ?? {}).enum).includes(method));
  if (!found) throw new Error(method + ": missing method");
  return found;
}

export const CODEX_PINNED_PROTOCOL_VERSION = "0.171.0";

export const BELLWOOD_CODEX_PROTOCOL_CONTRACT: CodexProtocolContract = {
  clientRequests: [
    "initialize",
    "skills/extraRoots/set",
    "skills/list",
    "model/list",
    "account/read",
    "account/rateLimits/read",
    "account/login/start",
    "account/login/cancel",
    "config/read",
    "thread/start",
    "thread/resume",
    "thread/fork",
    "thread/delete",
    "turn/start",
    "turn/steer",
    "turn/interrupt",
  ],
  serverNotifications: {
    "serverRequest/resolved": [{ path: "threadId" }, { path: "requestId" }],
    "thread/started": [{ path: "thread.id" }],
    "turn/started": [{ path: "turn.id" }],
    "turn/plan/updated": [{ path: "threadId" }, { path: "turnId" }, { path: "plan" }],
    "turn/completed": [
      { path: "turn.status", requiredEnumValues: ["completed", "interrupted", "failed"] },
      { path: "turn.error.message" },
      { path: "turn.error.codexErrorInfo", requiredEnumValues: ["usageLimitExceeded", "rateLimitExceeded"] },
    ],
    "item/started": [
      { path: "threadId" },
      { path: "turnId" },
      { path: "item[commandExecution].command" },
      { path: "item[commandExecution].commandActions" },
      { path: "item[webSearch].action" },
      { path: "item[fileChange].changes" },
      { path: "item[mcpToolCall].server" },
      { path: "item[mcpToolCall].tool" },
      { path: "item[webSearch].query" },
      { path: "item[agentMessage].id" },
    ],
    "item/completed": [
      { path: "threadId" },
      { path: "turnId" },
      { path: "item[agentMessage].text" },
      { path: "item[commandExecution].aggregatedOutput" },
    ],
    "item/reasoning/textDelta": [{ path: "itemId" }],
    "item/reasoning/summaryTextDelta": [{ path: "itemId" }],
    "item/agentMessage/delta": [{ path: "itemId" }, { path: "delta" }],
    "item/mcpToolCall/progress": [{ path: "threadId" }, { path: "turnId" }, { path: "itemId" }, { path: "message" }],
    "item/fileChange/patchUpdated": [{ path: "itemId" }, { path: "changes" }],
    "thread/tokenUsage/updated": [
      { path: "threadId" },
      { path: "turnId" },
      { path: "tokenUsage.last.inputTokens" },
      { path: "tokenUsage.last.cachedInputTokens" },
      { path: "tokenUsage.last.outputTokens" },
      { path: "tokenUsage.total.inputTokens" },
    ],
    "account/rateLimits/updated": [
      { path: "rateLimits.limitId" },
      { path: "rateLimits.primary.usedPercent" },
      { path: "rateLimits.primary.resetsAt" },
      { path: "rateLimits.primary.windowDurationMins" },
    ],
    "account/login/completed": [{ path: "loginId" }, { path: "success" }, { path: "error" }],
  },
  serverRequests: {
    "item/commandExecution/requestApproval": [{ path: "command" }, { path: "cwd" }],
    "item/fileChange/requestApproval": [{ path: "itemId" }, { path: "grantRoot" }],
    "mcpServer/elicitation/request": [
      { path: "threadId" },
      { path: "serverName" },
      { path: "mode", requiredEnumValues: ["form"] },
      { path: "_meta" },
    ],
    "item/tool/requestUserInput": [{ path: "threadId" }],
  },
  responseFiles: {
    "v2/SkillsListResponse.json": [{ path: "data" }],
    "v2/ModelListResponse.json": [{ path: "data" }],
    "v2/GetAccountResponse.json": [{ path: "account" }, { path: "requiresOpenaiAuth" }],
    "v2/GetAccountRateLimitsResponse.json": [{ path: "rateLimits" }],
    "v2/ConfigReadResponse.json": [{ path: "config" }],
    "v2/ThreadStartResponse.json": [{ path: "thread.id" }],
    "v2/ThreadResumeResponse.json": [{ path: "thread.id" }],
    "v2/ThreadForkResponse.json": [{ path: "thread.id" }],
    "v2/TurnStartResponse.json": [{ path: "turn.id" }],
    "v2/TurnSteerResponse.json": [{ path: "turnId" }],
    "v2/TurnInterruptResponse.json": [],
  },
};

/**
 * Precondition: baselineDir and currentDir are directories produced by `codex app-server generate-json-schema`.
 * Postcondition: evaluates semantic protocol compatibility against contract (defaulting to BELLWOOD_CODEX_PROTOCOL_CONTRACT), returning exitCode 0 for additive/description/untracked changes and exitCode 1 with diagnostic breakingIssues when a tracked method, required outbound constraint, consumed inbound field, required enum value, or tracked schema file breaks or fails to parse.
 */
export function evaluateCodexProtocolDrift(
  baselineDir: string,
  currentDir: string,
  contract: CodexProtocolContract = BELLWOOD_CODEX_PROTOCOL_CONTRACT,
): SchemaDriftEvaluation {
  return evaluateContract(diffJsonSchemaTrees(baselineDir, currentDir), baselineDir, currentDir, contract);
}

function evaluateContract(diff: JsonSchemaTreeDiff, baselineDir: string, currentDir: string, contract: CodexProtocolContract): SchemaDriftEvaluation {
  const breakingIssues: SchemaDriftIssue[] = [];
  const tracked = new Set<string>();
  const inspect = (file: string, check: (base: Schema, curr: Schema) => void) => {
    tracked.add(file);
    try {
      const load = (dir: string) => asSchema(JSON.parse(readFileSync(join(dir, file), "utf8")));
      check(load(baselineDir), load(currentDir));
    } catch (error) {
      breakingIssues.push({ surface: "schemaFile", target: file, reason: String(error) });
    }
  };
  const methods = (file: string, surface: SchemaDriftIssue["surface"], rules: Readonly<Record<string, readonly CodexProtocolFieldRule[]>>) =>
    inspect(file, (base, curr) => {
      for (const [target, fields] of Object.entries(rules)) {
        try {
          const before = methodSchema(base, target);
          const after = methodSchema(curr, target);
          if (surface === "clientRequest") {
            const reason = compareOutbound(base, curr, before, after, target);
            if (reason) breakingIssues.push({ surface, target, reason });
          } else {
            for (const reason of checkFields(base, curr, asSchema(properties(before).params), asSchema(properties(after).params), fields)) {
              breakingIssues.push({ surface, target, reason });
            }
          }
        } catch (error) {
          breakingIssues.push({ surface, target, reason: String(error) });
        }
      }
    });
  methods("ClientRequest.json", "clientRequest", Object.fromEntries(contract.clientRequests.map(method => [method, []])));
  methods("ServerRequest.json", "serverRequest", contract.serverRequests);
  methods("ServerNotification.json", "serverNotification", contract.serverNotifications);
  for (const [target, fields] of Object.entries(contract.responseFiles)) {
    inspect(target, (base, curr) => {
      for (const reason of checkFields(base, curr, base, curr, fields)) breakingIssues.push({ surface: "responseFile", target, reason });
    });
  }
  const breaking = breakingIssues.length > 0;
  return {
    diff, breaking, exitCode: breaking ? 1 : 0, breakingIssues,
    summary: breaking ? `Codex protocol contract: ${breakingIssues.length} breaking issues` : "Codex protocol contract compatible",
    additiveChanges: diff.added,
    untrackedChanges: [...diff.changed, ...diff.removed].filter(file => !tracked.has(file)),
  };
}

export function evaluateJsonSchemaDrift(diff: JsonSchemaTreeDiff, options?: SchemaDriftOptions): SchemaDriftEvaluation {
  if (options !== undefined) {
    return evaluateContract(diff, options.baselineDir, options.currentDir, options.contract ?? BELLWOOD_CODEX_PROTOCOL_CONTRACT);
  }
  const breaking = diff.removed.length > 0 || diff.changed.length > 0;
  const summary = breaking
    ? `Breaking JSON Schema drift detected: ${diff.removed.length} removed, ${diff.changed.length} changed, ${diff.added.length} added`
    : `No breaking JSON Schema drift (${diff.added.length} added, 0 removed, 0 changed)`;
  return {
    breaking,
    exitCode: breaking ? 1 : 0,
    summary,
    diff,
  };
}
