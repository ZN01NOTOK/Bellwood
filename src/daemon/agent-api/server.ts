import { setImmediate } from "node:timers/promises";
import { searchBodySchema } from "../../shared/search-input.ts";
import { validateTriggerEvent } from "../../shared/trigger-event.ts";
import { checkWorkerInput, groupIds, groupTarget, nameField, taskField, workerIdField, workerSchemas } from "../worker-input.ts";
import { requireReviewMatch, resolveReviewTarget, verifyReviewRefs } from "../git/review-target.ts";
import { dirname, resolve } from "node:path";
import { Readable } from "node:stream";
import Fastify, { type FastifyError, type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import {
  CAPABILITY_KINDS,
  ENV_HUB_SOCK,
  ENV_HUB_TOKEN,
  HUB_COMMANDS,
  HUB_ERROR_HTTP_STATUS,
  HUB_REQUEST_TIMEOUT_MS,
  HUB_TIMEOUT_CHECK_MS,
  LedgerRequestError,
  MAX_NAME_CHARS,
  MAX_MODEL_CHARS,
  ROUTER_DISPATCH_AGENT_PATH,
  SELF_RELOAD_AGENT_PATH,
  SELF_RELOAD_UNSUPPORTED_MESSAGE,
  TASK_GRAPH_STATUSES,
  hubCommandAllowed,
  hubPath,
  type HubCommand,
  type HubErrorCode,
  type HubResponse,
  type Ledger,
  type RouterAgentDispatchInput,
  type RouterCommandId,
  type SessionId,
  type SessionTokens,
} from "../../shared/index.ts";
import { HUB_LIMITS, checkHubLimit, formatHubLimitViolations, hubLimitMaximum, splitAskCardText, type HubLimitId } from "../../shared/hub-limits.ts";
import { API_ERRORS } from "../../shared/errors.ts";
import { LOG_PREFIX } from "../../shared/names.ts";
import { runHubSafely } from "../../hub/cli.ts";
import { isCrossPlatformAbsolutePath, isWindowsNamedPipe } from "../platform/index.ts";
import { listenOnRunSocket } from "../run-socket.ts";
import { unlessAborted } from "../sent-files.ts";
import type { RouterSandboxGuard } from "../router/sandbox.ts";
import type { WorkerPr, WorkerPrProbeResult } from "../../shared/hub.ts";
import type { SelfReloadStatus } from "../../shared/api.ts";
import type { HubCallContext, WorkspaceProbe } from "../../shared/ledger.ts";
import type { HubFileArg } from "../../shared/deliverables.ts";
import { GIT_PROBE_TIMEOUT_MS, HUB_SHUTDOWN_PREPARE_GRACE_MS, TASK_GROUP_CURSOR_MAX } from "../../shared/limits.ts";
import { AGENT_VENDORS, isAgentVendor, type AgentVendor, type ModelCatalog } from "../../shared/vendors.ts";
import { prepareModelQuotas, type AgentApiQuotaOptions } from "./model-quotas.ts";
import { vendorTranscriptPath, type TranscriptRef } from "../driver/transcript.ts";
import { hasUncommittedChanges, probePr as defaultProbePr, probePrByUrl as defaultProbePrByUrl, probeWorkspace as defaultProbeWorkspace } from "../git/index.ts";
import { WORKTREE_DIRTY_NOTE } from "../ledger/workers/text.ts";
import type { WorkerExit } from "../worker-exit.ts";
import type { TerminalManager } from "../terminal/manager.ts";
import { TERMINAL_BODY_SCHEMAS, isTerminalHubCommand, prepareTerminalHubCommand } from "./terminal.ts";

export interface AgentApiOptions {
  workerExit?: WorkerExit;
  ledger: Pick<
    Ledger,
    | "hubCall"
    | "searchBatches"
    | "assertSearchAccess"
    | "resolveTerminalHubTarget"
    | "reconcileHubBranches"
    | "sessionRole"
    | "sessionWorkerKind"
    | "reportHealth"
    | "inspectDispatch"
    | "workerStartFolder"
    | "workerPrTarget"
    | "reviewForShow"
    | "graphPrTargets"
    | "graphNeedsCapabilityInventory"
    | "graphAutoDispatchVendors"
    | "workerTranscriptTarget"
    | "shareHubFiles"
  >;
  /** Probe git outside the ledger transaction so a hung git call cannot stall the daemon. */
  probeWorkspace?: (folder: string) => Promise<WorkspaceProbe>;
  capabilityInventory?: Pick<import("../pm-capabilities/inventory.ts").CapabilityInventoryService, "get">;
  probePr?: (cwd: string, branch: string) => Promise<WorkerPrProbeResult>;
  probePrByUrl?: (cwd: string, url: string) => Promise<WorkerPrProbeResult>;
  findTranscript?: (ref: TranscriptRef) => string | null;
  refreshVendor?: (vendor: AgentVendor) => Promise<unknown>;
  models?: { list(options?: { refresh?: boolean | "unusable"; vendor?: AgentVendor }): Promise<ModelCatalog[]> };
  quota?: AgentApiQuotaOptions;
  sandboxGuard?: RouterSandboxGuard;
  onRouterDispatch?: (
    sessionId: SessionId,
    commandId: RouterCommandId,
    payload: RouterAgentDispatchInput,
  ) => Promise<{ text: string; data: unknown }>;
  selfReload?: (input: { sessionId: SessionId; build: boolean; cancel?: boolean; status?: boolean }) => { text: string; data: unknown };
  selfReloadStatus?: () => SelfReloadStatus | undefined;
  terminals?: () => TerminalManager | undefined;
  tokens: SessionTokens;
  logger?: boolean;
  log?: (line: string) => void;
  requestTimeoutMs?: number;
  timeoutCheckMs?: number;
  boundSocketPath?: () => string;
}

const BEARER = /^Bearer ([A-Za-z0-9_-]+)$/;

const pathField = { type: "string", minLength: 1 };
const noArgs = { type: "object", additionalProperties: false, properties: {} };

const folderOnly = { type: "object", additionalProperties: false, required: ["folder"], properties: { folder: pathField } };
const fileArgsField = {
  type: "array",
  items: {
    type: "object",
    additionalProperties: false,
    required: ["label", "path"],
    properties: {
      label: { type: ["string", "null"] },
      path: pathField,
    },
  },
};

const triggerIdOnly = { type: "object", additionalProperties: false, required: ["triggerId"], properties: { triggerId: workerIdField } };

const BODY_SCHEMAS: Record<HubCommand, object> = {
  status: { ...noArgs, properties: { after: workerIdField } },
  ack: { ...noArgs, required: ["messageIds"], properties: { messageIds: groupIds } },
  resume: { ...noArgs, required: ["stopId"], properties: { stopId: workerIdField } },
  checklist: { type: "object" },
  search: searchBodySchema,
  "project.create": {
    type: "object",
    additionalProperties: false,
    required: ["folder"],
    properties: { folder: pathField, name: nameField, description: { type: "string" } },
  },
  "project.attach": folderOnly,
  "project.detach": folderOnly,
  "project.setup": {
    type: "object",
    additionalProperties: false,
    required: ["command"],
    properties: { command: { type: ["string", "null"] } },
  },
  "memory.show": noArgs,
  "memory.set": {
    type: "object",
    additionalProperties: false,
    required: ["text"],
    properties: {
      text: { type: "string" },
      reason: { type: "string" },
    },
  },
  "role.list": noArgs,
  "role.show": { type: "object", additionalProperties: false, required: ["name"], properties: { name: nameField } },
  "role.set": { type: "object", additionalProperties: false, required: ["name", "text", "reason"], properties: { name: nameField, summary: { type: "string" }, text: { type: "string" }, reason: { type: "string" } } },
  "role.remove": { type: "object", additionalProperties: false, required: ["name", "reason"], properties: { name: nameField, reason: { type: "string" } } },
  "group.set": { type: "object", additionalProperties: false, properties: {
    ...groupTarget, status: { type: "string", enum: ["open", "closed"] }, add: groupIds, remove: groupIds, fromGroupId: workerIdField, name: nameField,
  } },
  "group.show": { type: "object", additionalProperties: false, properties: {
    groupId: workerIdField, workerId: workerIdField, messageId: workerIdField, history: { type: "boolean" },
    name: nameField, limit: workerIdField, cursor: { type: "string", maxLength: TASK_GROUP_CURSOR_MAX },
  } },
  ...workerSchemas,
  models: {
    type: "object",
    additionalProperties: false,
    properties: { vendor: { type: "string", minLength: 1, maxLength: MAX_MODEL_CHARS }, refresh: { type: "boolean" } },
  },
  caps: {
    type: "object",
    additionalProperties: false,
    properties: {
      kind: { type: "string", enum: [...CAPABILITY_KINDS] },
      vendor: { type: "string", enum: [...AGENT_VENDORS] },
      all: { type: "boolean" },
    },
  },
  ask: {
    type: "object",
    additionalProperties: false,
    required: ["text"],
    properties: {
      text: taskField,
      options: { type: "array", items: { type: "string" } },
      recommended: { type: "string", minLength: 1 },
      node: { type: "string", minLength: 1 },
      graphId: workerIdField,
      replaceItemId: workerIdField,
      files: fileArgsField,
    },
  },
  "ask.close": {
    type: "object",
    additionalProperties: false,
    properties: { itemId: workerIdField, messageId: workerIdField },
    oneOf: [{ required: ["itemId"] }, { required: ["messageId"] }],
  },
  "ask.list": noArgs,
  "ask.show": {
    type: "object",
    additionalProperties: false,
    properties: { itemId: workerIdField, messageId: workerIdField },
    oneOf: [{ required: ["itemId"] }, { required: ["messageId"] }],
  },
  "trigger.add": {
    type: "object",
    additionalProperties: false,
    required: ["name", "body"],
    oneOf: [{ required: ["on"] }, { required: ["event"] }],
    properties: {
      event: { type: "object" },
      name: nameField,
      on: { type: "string", minLength: 1 },
      body: taskField,
      once: { type: "boolean" },
      immediate: { type: "boolean" },
      maxPerHour: { type: "integer" },
      expiresMs: { type: "integer" },
      graphId: workerIdField,
      workerId: workerIdField,
    },
  },
  "trigger.list": noArgs,
  "trigger.show": triggerIdOnly,
  "trigger.test": {
    type: "object", additionalProperties: false, oneOf: [{ required: ["triggerId"] }, { required: ["event"] }],
    properties: { triggerId: workerIdField, event: { type: "object" }, groupId: workerIdField },
  },
  "trigger.edit": {
    type: "object",
    additionalProperties: false,
    required: ["triggerId"],
    anyOf: [{ required: ["immediate"] }, { required: ["event"] }, { required: ["name"] }, { required: ["on"] }, { required: ["body"] }, { required: ["maxPerHour"] }, { required: ["expiresMs"] }],
    properties: {
      event: { type: "object" },
      triggerId: workerIdField,
      name: nameField,
      on: { type: "string", minLength: 1 },
      body: taskField,
      immediate: { type: "boolean" },
      maxPerHour: { type: "integer" },
      expiresMs: { type: "integer" },
    },
  },
  "trigger.pause": triggerIdOnly,
  "trigger.resume": triggerIdOnly,
  "trigger.remove": triggerIdOnly,
  "router.report": {
    type: "object",
    additionalProperties: false,
    required: ["summary"],
    properties: {
      summary: { type: "string", minLength: 1 },
      links: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["label", "target"],
          properties: {
            label: { type: "string", minLength: 1 },
            target: { type: "string", minLength: 1 },
          },
        },
      },
      files: fileArgsField,
    },
  },
  "graph.create": {
    type: "object",
    additionalProperties: false,
    required: ["specJson"],
    properties: {
      title: { type: "string" },
      specJson: { type: "string", minLength: 1 },
    },
  },
  "graph.show": {
    type: "object",
    additionalProperties: false,
    properties: { graphId: workerIdField },
  },
  "graph.list": {
    type: "object",
    additionalProperties: false,
    properties: {
      all: { type: "boolean" },
      status: { type: "string", enum: [...TASK_GRAPH_STATUSES] },
    },
  },
  "graph.patch": {
    type: "object",
    additionalProperties: false,
    required: ["specJson"],
    properties: {
      graphId: workerIdField,
      specJson: { type: "string", minLength: 1 },
    },
  },
  "graph.done": {
    type: "object",
    additionalProperties: false,
    required: ["nodeKey"],
    properties: {
      nodeKey: { type: "string", minLength: 1 },
      graphId: workerIdField,
      prUrl: { type: "string" },
      commit: { type: "string" },
      branch: { type: "string" },
      summary: { type: "string" },
      note: taskField,
    },
  },
  "graph.decide": {
    type: "object",
    additionalProperties: false,
    required: ["nodeKey", "choice"],
    properties: {
      nodeKey: { type: "string", minLength: 1 },
      graphId: workerIdField,
      choice: { type: "string", minLength: 1 },
      note: { type: "string" },
    },
  },
  "graph.skip": {
    type: "object",
    additionalProperties: false,
    required: ["nodeKey"],
    properties: {
      nodeKey: { type: "string", minLength: 1 },
      graphId: workerIdField,
      reason: { type: "string" },
    },
  },
  "graph.cancel": {
    type: "object",
    additionalProperties: false,
    properties: {
      graphId: workerIdField,
      reason: { type: "string" },
    },
  },
  "graph.finish": {
    type: "object",
    additionalProperties: false,
    required: ["summary"],
    properties: {
      graphId: workerIdField,
      unmergedOk: { type: "boolean" },
      summary: { type: "string", minLength: 1 },
    },
  },
  ...TERMINAL_BODY_SCHEMAS,
};

const FIELD_KINDS: Partial<Record<HubCommand, Record<string, "path" | "name">>> = {
  "project.create": { name: "name", folder: "path" },
  "project.attach": { folder: "path" },
  "project.detach": { folder: "path" },
  "worker.start": { title: "name", group: "name" },
  "trigger.add": { name: "name" },
  "trigger.edit": { name: "name" },
  "terminal.run": { folder: "path" },
};
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/u;

const STRING_LIMITS: Partial<Record<HubCommand, Readonly<Record<string, HubLimitId>>>> = {
  "project.create": { folder: "project.folder", name: "project.name", description: "project.description" },
  "project.attach": { folder: "project.folder" },
  "project.detach": { folder: "project.folder" },
  "project.setup": { command: "project.setup" },
  "memory.set": { text: "memory.text", reason: "memory.reason" },
  "role.show": { name: "role.name" },
  "role.set": { name: "role.name", summary: "role.summary", text: "memory.text", reason: "memory.reason" },
  "role.remove": { name: "role.name", reason: "memory.reason" },
  "worker.start": { title: "worker.title", group: "worker.group", newGroup: "worker.group", task: "worker.task", role: "role.name", model: "worker.model", node: "step.key" },
  "group.set": { name: "worker.group", newGroup: "worker.group" },
  "group.show": { name: "worker.group" },
  "worker.list": { role: "role.name" },
  "worker.send": { text: "worker.task" },
  ask: { node: "step.key" },
  "trigger.add": { name: "trigger.name", on: "trigger.command", body: "trigger.body" },
  "trigger.edit": { name: "trigger.name", on: "trigger.command", body: "trigger.body" },
  "router.report": { summary: "router.reportSummary" },
  "graph.create": { title: "graph.title", specJson: "graph.spec" },
  "graph.patch": { specJson: "graph.spec" },
  "graph.done": { nodeKey: "step.key", summary: "step.artifactSummary", note: "step.doneNote" },
  "graph.decide": { nodeKey: "step.key", choice: "decide.choice", note: "decide.note" },
  "graph.skip": { nodeKey: "step.key", reason: "graph.reason" },
  "graph.cancel": { reason: "graph.reason" },
  "graph.finish": { summary: "graph.finishSummary" },
  "terminal.run": { folder: "project.folder", command: "terminal.input" },
  "terminal.send": { text: "terminal.input" },
};

class HubError extends Error {
  readonly code: HubErrorCode;
  constructor(code: HubErrorCode, message: string) {
    super(message);
    this.name = "HubError";
    this.code = code;
  }
}

function checkFieldLimit(id: HubLimitId, value: string): void {
  const violation = checkHubLimit(id, HUB_LIMITS[id].unit === "chars" ? value.trim() : value);
  if (violation !== null) throw new HubError("invalid", formatHubLimitViolations([violation]));
}

function checkFields(command: HubCommand, body: Record<string, unknown>): void {
  if ((command === "trigger.add" || command === "trigger.edit" || command === "trigger.test") && body.event !== undefined) {
    const result = validateTriggerEvent(body.event);
    if (!result.ok) throw new HubError("invalid", result.error);
    if (["on", "once", "workerId", "graphId"].some(key => key in body)) throw new HubError("invalid", "事件规则不能混用命令触发参数");
  }
  for (const [field, id] of Object.entries(STRING_LIMITS[command] ?? {})) {
    const value = body[field];
    if (typeof value === "string") checkFieldLimit(id, value);
  }
  if (command === "ask" && typeof body.text === "string" && body.text.trim() !== "") {
    const split = splitAskCardText(body.text, typeof body.node === "string" && body.node.trim() !== "");
    if (!split.ok) throw new HubError("invalid", formatHubLimitViolations(split.violations));
  }
  if ((command === "ask" || command === "router.report") && Array.isArray(body.files)) {
    const violation = checkHubLimit("files", body.files);
    if (violation !== null) throw new HubError("invalid", formatHubLimitViolations([violation]));
    for (const file of body.files as HubFileArg[]) {
      if (typeof file.label === "string") checkFieldLimit("fileLabel", file.label);
      checkFieldLimit("filePath", file.path);
    }
  }
  for (const [field, kind] of Object.entries(FIELD_KINDS[command] ?? {})) {
    const value = body[field];
    if (typeof value !== "string") continue;
    if (kind === "path" && !isCrossPlatformAbsolutePath(value)) {
      throw new HubError("invalid", `参数不对：${field} 必须是绝对路径`);
    }
    if (kind === "path" && value.includes("\0")) throw new HubError("invalid", `参数不对：${field} 不能含 NUL 字符`);
    if (kind === "name" && CONTROL_CHARS.test(value)) throw new HubError("invalid", `参数不对：${field} 不能含 NUL 或控制字符`);
  }
}

function send(reply: FastifyReply, response: HubResponse): FastifyReply {
  return reply.code(response.ok ? 200 : HUB_ERROR_HTTP_STATUS[response.code]).send(response);
}

interface SchemaIssue {
  keyword: string;
  instancePath: string;
  params: Record<string, unknown>;
}

const TYPE_NAMES: Record<string, string> = { string: "文字", integer: "整数", number: "数字", boolean: "true 或 false", object: "对象（JSON）", array: "列表", null: "null" };

const fieldOf = (issue: SchemaIssue): string => issue.instancePath.replace(/^\//, "").replaceAll("/", ".");

function describeIssue(issue: SchemaIssue, all: readonly SchemaIssue[]): string {
  const field = fieldOf(issue);
  const target = field === "" ? "请求体" : field;
  const params = issue.params;
  switch (issue.keyword) {
    case "required": {
      // anyOf reports required for every branch; merge them into one "missing a or b" message.
      const missing = all.filter((i) => i.keyword === "required" && fieldOf(i) === field).map((i) => String(i.params.missingProperty));
      return `缺 ${[...new Set(missing)].join(" 或 ")}`;
    }
    case "additionalProperties":
      return `多了 ${String(params.additionalProperty)}`;
    case "type": {
      const names = String(params.type).split(",").map((t) => TYPE_NAMES[t] ?? t);
      return `${target}${field === "" ? "" : " "}必须是${names.join("或")}`;
    }
    case "minLength":
      return params.limit === 1 ? `${target} 不能是空的` : `${target} 不能少于 ${String(params.limit)} 个字`;
    case "maxLength":
      return `${target} 不能超过 ${String(params.limit)} 个字`;
    case "minimum":
      return `${target} 不能小于 ${String(params.limit)}`;
    case "enum":
      return `${target} 只能是 ${(params.allowedValues as unknown[]).join("、")}`;
    default:
      return `${target} 的值不对`;
  }
}

function describeValidation(issues: readonly SchemaIssue[]): string {
  const first = issues.find((i) => i.keyword !== "anyOf" && i.keyword !== "oneOf") ?? issues[0];
  return first === undefined ? "请求内容不对" : describeIssue(first, issues);
}

function describeFramework(err: FastifyError): string {
  switch (err.code) {
    case "FST_ERR_CTP_INVALID_MEDIA_TYPE":
      return "请求的内容类型必须是 application/json";
    case "FST_ERR_CTP_EMPTY_JSON_BODY":
      return "请求体是空的，要给一个 JSON 对象";
    case "FST_ERR_CTP_INVALID_CONTENT_LENGTH":
      return "请求体的长度和声明的不一致";
    case "FST_ERR_BAD_URL":
      return "网址里有解不开的编码";
    default:
      return err instanceof SyntaxError || err.code === "FST_ERR_CTP_INVALID_JSON_BODY" ? "请求体不是合法的 JSON" : "请求的格式不对";
  }
}

const reasonOf = (err: HubError | LedgerRequestError): string => err.message;

function fail(reply: FastifyReply, code: HubErrorCode, message: string): FastifyReply {
  return send(reply, { ok: false, code, message });
}

const UNAUTHORIZED_MESSAGE = "令牌不对或已作废：这个会话不能再用 hub";

async function prepareWorkerStart(
  opts: AgentApiOptions,
  probeWorkspace: NonNullable<AgentApiOptions["probeWorkspace"]>,
  sessionId: SessionId,
  body: Record<string, unknown>,
  signal: AbortSignal,
  stillAuthorized: () => boolean,
  scope?: HubCallContext["dispatchScope"],
): Promise<HubCallContext> {
  const context: HubCallContext = scope ? { dispatchScope: scope } : {};
  if (opts.refreshVendor && isAgentVendor(body.vendor)) await opts.refreshVendor(body.vendor);
  const { capabilityInventory } = opts;
  const needsInventory = capabilityInventory !== undefined &&
    (body.noOuterSandbox === true || body.caps === "custom" || (typeof body.node === "string" && body.node.trim() !== ""));
  if (signal.aborted || !stillAuthorized() || (body.noWorktree === true && !needsInventory)) return context;
  const folder = scope?.folder ?? opts.ledger.workerStartFolder(sessionId);
  if (needsInventory) {
    context.capabilityInventory = await capabilityInventory.get({ projectDir: folder });
  }
  if (!signal.aborted && stillAuthorized() && body.noWorktree !== true && folder !== null) {
    if (body.review !== undefined) {
      try {
        context.reviewPreflight = requireReviewMatch(await resolveReviewTarget(folder, body.review, signal));
      } catch (error) {
        throw new LedgerRequestError("invalid", `不能开审：${(error as Error).message}`);
      }
      return context;
    }
    context.workspace = opts.workerExit?.enroll
      ? await defaultProbeWorkspace(folder, { metadataOnly: true, signal }) : await probeWorkspace(folder);
  }
  return context;
}

function createPreparation(opts: AgentApiOptions) {
  const { ledger } = opts;
  const probeWorkspace = opts.probeWorkspace ?? ((folder: string) => defaultProbeWorkspace(folder));
  const probePr = opts.probePr ?? ((cwd: string, branch: string) => defaultProbePr(cwd, branch));
  const probePrByUrl = opts.probePrByUrl ?? ((cwd: string, url: string) => defaultProbePrByUrl(cwd, url));
  const findTranscript = opts.findTranscript ?? ((ref: TranscriptRef) => vendorTranscriptPath(ref));

  return async (
    sessionId: SessionId,
    command: HubCommand,
    body: Record<string, unknown>,
    signal: AbortSignal,
    stillAuthorized: () => boolean = () => true,
  ): Promise<HubCallContext> => {
    const role = ledger.sessionRole(sessionId);
    if (role === null || !hubCommandAllowed(role, command, role === "worker" ? ledger.sessionWorkerKind?.(sessionId) : undefined)) return {};
    checkWorkerInput(command, body);
    if (command === "worker.start") {
      const scope = ledger.inspectDispatch?.(sessionId, body);
      if (scope?.replayOnly) return { dispatchScope: scope };
      if (scope) return prepareWorkerStart(opts, probeWorkspace, sessionId, body, signal, stillAuthorized, scope);
    }
    if (isTerminalHubCommand(command)) {
      return prepareTerminalHubCommand({ ledger, terminals: opts.terminals, stillAuthorized }, sessionId, command, body, signal);
    }
    const reconcile = ledger.reconcileHubBranches?.(sessionId, command, body, signal);
    if (reconcile != null) await reconcile;
    if (signal.aborted) return {};
    if (command === "ask" || command === "router.report") {
      const files = body.files as HubFileArg[] | undefined;
      if (files === undefined || files.length === 0) return {};
      return { sharedFiles: await ledger.shareHubFiles(sessionId, files, signal) };
    }
    if (command === "status") {
      const selfReload = role === "pm" ? opts.selfReloadStatus?.() : undefined;
      return selfReload === undefined ? {} : { selfReload };
    }
    if (command === "models") {
      const vendor = isAgentVendor(body.vendor) ? body.vendor : undefined;
      if (body.vendor !== undefined && vendor === undefined) return {};
      const refresh = body.refresh === true;
      const [modelCatalogs, vendorQuotas] = await Promise.all([
        opts.models?.list({ refresh, ...(vendor ? { vendor } : {}) }),
        prepareModelQuotas(opts.quota, vendor, refresh, signal),
      ]);
      return { modelCatalogs, vendorQuotas };
    }
    if (command === "caps") {
      if (opts.capabilityInventory === undefined || signal.aborted) return {};
      const folder = ledger.workerStartFolder(sessionId);
      const capabilityInventory = await opts.capabilityInventory.get({ projectDir: folder });
      return signal.aborted ? {} : { capabilityInventory };
    }
    if (command === "worker.show") {
      const review = body.task || body.report ? null : ledger.reviewForShow?.(sessionId, body.workerId as number);
      const currentReview = review ? await verifyReviewRefs(review.repo, review.snapshot, signal) : undefined;
      const target = body.report ? null : ledger.workerPrTarget(sessionId, body.workerId as number);
      const pr = target === null ? null : await probePr(target.cwd, target.branch);
      if (signal.aborted) return {};
      const ref = ledger.workerTranscriptTarget(sessionId, body.workerId as number);
      const transcript = ref === null ? null : findTranscript(ref);
      return { ...(currentReview ? { currentReview } : {}), ...(pr === null ? {} : { pr }), transcript };
    }
    if (command === "graph.finish") {
      const targets = ledger.graphPrTargets?.(sessionId, body.graphId as number | undefined) ?? [];
      if (targets.length === 0) return {};
      const entries = await Promise.all(
        targets.map(async (t) => {
          const key = "prUrl" in t ? t.prUrl : t.branch;
          const res = await ("prUrl" in t ? probePrByUrl(t.cwd, t.prUrl) : probePr(t.cwd, t.branch)).catch(() => null);
          return res !== null && !("unavailable" in res) ? ([key, res] as const) : null;
        }),
      );
      const graphPrs: Record<string, WorkerPr> = {};
      for (const entry of entries) {
        if (entry !== null) graphPrs[entry[0]] = entry[1];
      }
      return { graphPrs };
    }
    if (
      command === "graph.create" ||
      command === "graph.patch" ||
      command === "graph.done" ||
      command === "graph.decide" ||
      command === "graph.skip"
    ) {
      const context: HubCallContext = {};
      const folder = ledger.workerStartFolder(sessionId);
      if (folder !== null) context.workspace = opts.workerExit?.enroll
        ? await defaultProbeWorkspace(folder, { metadataOnly: true, signal }) : await probeWorkspace(folder);
      if (signal.aborted) return context;
      if (opts.capabilityInventory !== undefined && (ledger.graphNeedsCapabilityInventory?.(sessionId, command, body) ?? true)) {
        context.capabilityInventory = await opts.capabilityInventory.get({ projectDir: folder });
        if (signal.aborted) return context;
      }
      if (opts.refreshVendor) {
        const refresh = opts.refreshVendor;
        await Promise.all((ledger.graphAutoDispatchVendors?.(sessionId, command, body) ?? []).map((v) => refresh(v)));
      }
      return context;
    }
    return command === "worker.start" ? prepareWorkerStart(opts, probeWorkspace, sessionId, body, signal, stillAuthorized) : {};
  };
}

export function createAgentApi(opts: AgentApiOptions): FastifyInstance {
  const { ledger, tokens } = opts;
  const prepare = createPreparation(opts);
  const requestTimeoutMs = opts.requestTimeoutMs ?? HUB_REQUEST_TIMEOUT_MS;
  const app = Fastify({
    logger: opts.logger ?? false,
    bodyLimit: HUB_LIMITS.request.max,
    requestTimeout: requestTimeoutMs,
    // Node swaps headersTimeout and requestTimeout when headersTimeout is larger, so both are lowered to cut half-sent requests after about 15 seconds.
    http: { headersTimeout: requestTimeoutMs, connectionsCheckingInterval: opts.timeoutCheckMs ?? HUB_TIMEOUT_CHECK_MS },
    // close() drops open connections instead of waiting, so shutdown always finishes.
    forceCloseConnections: true,
    // Reject unknown fields and wrong types instead of silently stripping or coercing them.
    ajv: { customOptions: { removeAdditional: false, coerceTypes: false, useDefaults: false } },
    frameworkErrors: (err, _req, reply) => {
      void fail(reply, "invalid", `参数不对：${describeFramework(err)}`);
    },
  });
  const authOf = new WeakMap<FastifyRequest, { sessionId: SessionId; token: string }>();

  // On close, cancel pending prepares first, then wait for in-flight handlers after connections drop.
  const closing = new AbortController();
  const handlers = new Set<Promise<unknown>>();
  const preparing = new Set<Promise<unknown>>();
  app.addHook("preClose", (done) => {
    closing.abort();
    done();
  });
  app.addHook("onClose", async () => {
    while (handlers.size > 0) await Promise.all(handlers);
    // Pending prepares settle on abort, but reads stuck in open() cannot be cancelled, so wait at most HUB_SHUTDOWN_PREPARE_GRACE_MS.
    if (preparing.size === 0) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.all(preparing),
      new Promise<void>((resolve) => (timer = setTimeout(resolve, HUB_SHUTDOWN_PREPARE_GRACE_MS))),
    ]);
    clearTimeout(timer);
  });
  const runPrepare = (sessionId: SessionId, command: HubCommand, body: Record<string, unknown>, stillAuthorized: () => boolean): Promise<HubCallContext | null> => {
    const work = prepare(sessionId, command, body, closing.signal, stillAuthorized);
    const settled = work.then(
      () => undefined,
      () => undefined,
    );
    preparing.add(settled);
    void settled.then(() => preparing.delete(settled));
    return unlessAborted(work, closing.signal, () => null);
  };
  const shuttingDown = (reply: FastifyReply) => fail(reply, "shutting_down", API_ERRORS.shutting_down.text);
  const tracked =
    (handler: (req: FastifyRequest, reply: FastifyReply) => Promise<FastifyReply>) =>
    async (req: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> => {
      if (closing.signal.aborted) return shuttingDown(reply);
      const run = handler(req, reply);
      const settled = run.then(
        () => undefined,
        () => undefined,
      );
      handlers.add(settled);
      void settled.then(() => handlers.delete(settled));
      try {
        return await run;
      } catch (error) {
        if (closing.signal.aborted) return shuttingDown(reply);
        throw error;
      }
    };

  const reportHealth = (error: string | null) => {
    try {
      ledger.reportHealth("agent-api", error);
    } catch (err) {
      app.log.error({ err }, "agent-api reportHealth failed");
      opts.log?.(`${LOG_PREFIX} agent 接口记健康状态失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  // Authenticate before routing, reading the body, or touching the ledger.
  app.addHook("onRequest", async (req, reply) => {
    const match = BEARER.exec(req.headers.authorization ?? "");
    const token = match?.[1] ?? "";
    const sessionId = match === null ? null : tokens.resolve(token);
    if (sessionId === null) return fail(reply, "unauthorized", UNAUTHORIZED_MESSAGE);
    authOf.set(req, { sessionId, token });
  });

  app.setErrorHandler((err: FastifyError | HubError | LedgerRequestError, req, reply) => {
    if (closing.signal.aborted) return shuttingDown(reply);
    if (err instanceof HubError || err instanceof LedgerRequestError) return fail(reply, err.code, reasonOf(err));
    if ((err as FastifyError).code === "FST_ERR_CTP_BODY_TOO_LARGE") {
      const rule = req.routeOptions.url === "/hub/cli" ? "cliRequest" : "request";
      return fail(reply, "invalid", `参数不对：请求体上限 ${hubLimitMaximum(rule)}`);
    }
    const validation = (err as FastifyError).validation;
    if (validation !== undefined) {
      req.log.info({ err }, "agent-api request body rejected");
      return fail(reply, "invalid", `参数不对：${describeValidation(validation as unknown as SchemaIssue[])}`);
    }
    const status = (err as FastifyError).statusCode;
    if (status !== undefined && status >= 400 && status < 500) {
      req.log.info({ err }, "agent-api request rejected by fastify");
      return fail(reply, "invalid", `参数不对：${describeFramework(err as FastifyError)}`);
    }
    req.log.error({ err }, "agent-api request failed");
    opts.log?.(`${LOG_PREFIX} hub 请求出错（${req.method} ${req.url.split("?", 1)[0]}）：${err.message}`);
    reportHealth(err.message);
    return fail(reply, "internal", API_ERRORS.internal.text);
  });

  app.setNotFoundHandler((req, reply) => fail(reply, "invalid", `未知命令：${req.method} ${req.url.split("?", 1)[0]}`));

  for (const command of HUB_COMMANDS) {
    const schema = { body: BODY_SCHEMAS[command], ...(command.startsWith("worker.") ? { querystring: noArgs } : {}) };
    app.post(hubPath(command), { schema }, tracked(async (req, reply) => {
      const auth = authOf.get(req);
      if (auth === undefined) throw new Error("agent-api: request reached a route without a session");
      const role = ledger.sessionRole(auth.sessionId);
      if (opts.sandboxGuard) {
        opts.sandboxGuard.assertRegularHubAllowed(role);
      } else if (role === "assistant") {
        throw new LedgerRequestError("forbidden", "总助调度会话严禁调用普通 hub 命令，只能调用 hub dispatch");
      }
      const body = req.body as Record<string, unknown>;
      checkFields(command, body);
      const stillAuthorized = () => tokens.resolve(auth.token) === auth.sessionId;
      // The token may be revoked while the body uploads, so check before preparing.
      if (!stillAuthorized()) return fail(reply, "unauthorized", UNAUTHORIZED_MESSAGE);
      const context = await runPrepare(auth.sessionId, command, body, stillAuthorized);
      if (context === null || closing.signal.aborted) return shuttingDown(reply);
      // Prepares (large copies, git probes) take time, so check the token again before calling the ledger.
      if (!stillAuthorized()) return fail(reply, "unauthorized", UNAUTHORIZED_MESSAGE);
      if (command === "search" && ledger.searchBatches) {
        const read = ledger.searchBatches(auth.sessionId, body as never);
        try {
          let step = read.next();
          while (!step.done) {
            await unlessAborted(step.value ?? setImmediate(), closing.signal, () => {});
            if (closing.signal.aborted) return shuttingDown(reply);
            if (!stillAuthorized()) return fail(reply, "unauthorized", UNAUTHORIZED_MESSAGE);
            step = read.next();
          }
          if (!stillAuthorized()) return fail(reply, "unauthorized", UNAUTHORIZED_MESSAGE);
          reportHealth(null);
          return send(reply, { ok: true, ...step.value });
        } finally { read.return(undefined as never); }
      }
      const result = ledger.hubCall(auth.sessionId, command, body as never, context);
      // Status can run repository filters. Only probe after the Worker and its execution have committed.
      if (opts.workerExit?.enroll && command === "worker.start" && context.workspace?.kind === "ok" &&
          result.data && "worker" in result.data && result.data.worker) {
        const execution = !opts.workerExit.gate.slotOf(result.data.worker.id) && opts.workerExit.current(result.data.worker.id);
        const folder = execution && ledger.workerStartFolder(auth.sessionId);
        if (folder && execution) {
          const launch = opts.workerExit.bind(execution.sessionId);
          const dirty = launch && await hasUncommittedChanges(folder, {
            launch, timeoutMs: GIT_PROBE_TIMEOUT_MS, signal: closing.signal,
          }).catch(() => null);
          if (closing.signal.aborted) return shuttingDown(reply);
          if (!stillAuthorized()) return fail(reply, "unauthorized", UNAUTHORIZED_MESSAGE);
          if (dirty) result.text += WORKTREE_DIRTY_NOTE;
          else if (dirty == null) result.text += "未能核对主文件夹的未提交改动，Worker 只能看到已提交的内容。";
        }
      }
      reportHealth(null);
      return send(reply, { ok: true, text: result.text, data: result.data });
    }));
  }

  const selfReloadSchema = {
    type: "object",
    additionalProperties: false,
    properties: {
      build: { type: "boolean" },
      cancel: { type: "boolean" },
      status: { type: "boolean" },
    },
  };
  app.post(SELF_RELOAD_AGENT_PATH, { schema: { body: selfReloadSchema } }, tracked(async (req, reply) => {
    const auth = authOf.get(req);
    if (auth === undefined) throw new Error("agent-api: request reached self.reload without a session");
    // Only PMs may restart the daemon.
    if (ledger.sessionRole(auth.sessionId) !== "pm") throw new LedgerRequestError("forbidden", "只有项目经理可以调用 hub self-reload");
    if (!opts.selfReload) throw new LedgerRequestError("conflict", SELF_RELOAD_UNSUPPORTED_MESSAGE);
    const body = req.body as { build?: boolean; cancel?: boolean; status?: boolean };
    const modeCount = Number(body.build === true) + Number(body.cancel === true) + Number(body.status === true);
    if (modeCount > 1) throw new LedgerRequestError("invalid", "--build、--cancel 和 --status 不能同时用");
    const result = opts.selfReload({
      sessionId: auth.sessionId,
      build: body.build === true,
      ...(body.cancel === true ? { cancel: true } : {}),
      ...(body.status === true ? { status: true } : {}),
    });
    reportHealth(null);
    return reply.code(200).send({ ok: true, text: result.text, data: result.data });
  }));

  const routerDispatchSchema = {
    type: "object",
    additionalProperties: false,
    required: ["op", "device"],
    properties: {
      op: {
        type: "string",
        enum: ["pm", "worker-start", "worker-stop", "worker-send", "worker-end", "worker-list", "project-create", "project-show"],
      },
      device: { type: "string", minLength: 1, maxLength: MAX_NAME_CHARS * 2 },
      pmId: workerIdField,
      projectId: workerIdField,
      workerId: workerIdField,
      title: { type: "string", minLength: 1, maxLength: MAX_NAME_CHARS * 2 },
      vendor: { type: "string", minLength: 1, maxLength: MAX_MODEL_CHARS },
      model: { type: "string", minLength: 1, maxLength: MAX_MODEL_CHARS },
      effort: { type: "string", minLength: 1, maxLength: MAX_MODEL_CHARS },
      readonly: { type: "boolean" },
      noWorktree: { type: "boolean" },
      verbatim: { type: "boolean" },
      text: taskField,
      task: taskField,
      folder: pathField,
      name: nameField,
      pmName: nameField,
    },
  };

  app.post(ROUTER_DISPATCH_AGENT_PATH, { schema: { body: routerDispatchSchema, querystring: noArgs } }, tracked(async (req, reply) => {
    const auth = authOf.get(req);
    if (auth === undefined) throw new Error("agent-api: request reached router.dispatch without a session");
    const role = ledger.sessionRole(auth.sessionId);
    if (role !== "assistant") {
      throw new LedgerRequestError("forbidden", "只有总助调度会话可以调用 hub dispatch");
    }
    if (!opts.sandboxGuard || !opts.onRouterDispatch) {
      throw new LedgerRequestError("forbidden", "当前服务未启用总助调度通道");
    }
    const commandId = opts.sandboxGuard.assertCanDispatch(auth.sessionId, role);
    const body = req.body as Record<string, unknown>;
    if (typeof body.text === "string") checkFieldLimit("worker.task", body.text);
    if (typeof body.task === "string") checkFieldLimit("worker.task", body.task);
    if (typeof body.folder === "string") {
      checkFieldLimit("project.folder", body.folder);
      if (body.folder.includes("\0")) {
        throw new HubError("invalid", "参数不对：folder 不能含 NUL 字符");
      }
    }
    for (const field of ["title", "name", "pmName", "device"] as const) {
      const v = body[field];
      if (typeof v === "string" && CONTROL_CHARS.test(v)) {
        throw new HubError("invalid", `参数不对：${field} 不能含 NUL 或控制字符`);
      }
    }
    if (tokens.resolve(auth.token) !== auth.sessionId) return fail(reply, "unauthorized", UNAUTHORIZED_MESSAGE);
    const result = await opts.onRouterDispatch(
      auth.sessionId,
      commandId,
      body as unknown as RouterAgentDispatchInput,
    );
    // Scheduling mutates the ledger, so it is never abandoned midway; onClose waits for it.
    if (closing.signal.aborted) return shuttingDown(reply);
    reportHealth(null);
    return reply.code(200).send({ ok: true, text: result.text, data: result.data });
  }));

  const hubCliPipeSchema = {
    type: "object",
    additionalProperties: false,
    required: ["argv", "cwd"],
    properties: {
      argv: { type: "array", items: { type: "string" } },
      cwd: { type: "string" },
      msystem: { type: "string" },
      exepath: { type: "string" },
      stdinUtf8: { type: "string" },
      stdinInvalidUtf8: { type: "boolean" },
    },
  };

  app.post("/hub/cli", { bodyLimit: HUB_LIMITS.cliRequest.max, schema: { body: hubCliPipeSchema, querystring: noArgs } }, tracked(async (req, reply) => {
    const auth = authOf.get(req);
    if (auth === undefined) throw new Error("agent-api: request reached /hub/cli without a session");
    const sock = opts.boundSocketPath?.() ?? "";
    if (!sock) return fail(reply, "internal", API_ERRORS.internal.text);
    const body = req.body as {
      argv: string[]; cwd: string; msystem?: string; exepath?: string; stdinUtf8?: string; stdinInvalidUtf8?: boolean;
    };
    let search = false;
    let stdout = "";
    let stderr = "";
    const exitCode = await runHubSafely({
      onSearch: () => { search = true; },
      argv: body.argv,
      cwd: body.cwd || process.cwd(),
      env: {
        [ENV_HUB_TOKEN]: auth.token,
        [ENV_HUB_SOCK]: sock,
        ...(body.msystem !== undefined ? { MSYSTEM: body.msystem } : {}),
        ...(body.exepath !== undefined ? { EXEPATH: body.exepath } : {}),
      },
      stdin: () => {
        if (body.stdinInvalidUtf8) {
          return Readable.from([Buffer.from([0xff, 0xfe])]);
        }
        return Readable.from(body.stdinUtf8 !== undefined ? [Buffer.from(body.stdinUtf8, "utf8")] : []);
      },
      stdout: { write: (chunk: string) => { stdout += chunk; } },
      stderr: { write: (chunk: string) => { stderr += chunk; } },
    });
    if (closing.signal.aborted) return shuttingDown(reply);
    if (tokens.resolve(auth.token) !== auth.sessionId) return fail(reply, "unauthorized", UNAUTHORIZED_MESSAGE);
    if (search && exitCode === 0) ledger.assertSearchAccess?.(auth.sessionId);
    return reply.code(200).send({ exitCode, stdout, stderr });
  }));

  return app;
}

export interface AgentApiListenOptions extends AgentApiOptions {
  runDir: string;
  hubSock: string;
  env?: Record<string, string | undefined>;
}

export interface RunningAgentApi {
  app: FastifyInstance;
  socketPath: string;
  close(): Promise<void>;
}

export async function startAgentApi(opts: AgentApiListenOptions): Promise<RunningAgentApi> {
  if (!isWindowsNamedPipe(opts.hubSock) && resolve(dirname(opts.hubSock)) !== resolve(opts.runDir)) {
    throw new Error(`hubSock must be directly inside runDir: ${opts.hubSock}`);
  }
  let activeSocketPath = opts.hubSock;
  const app = createAgentApi({ ...opts, boundSocketPath: () => activeSocketPath });
  const socketPath = await listenOnRunSocket(
    opts.hubSock,
    (path) => app.listen({ path }).then(() => undefined),
    () => app.close(),
    { log: opts.log, ...(opts.env ? { env: opts.env } : {}) },
  );
  activeSocketPath = socketPath;
  return { app, socketPath, close: () => app.close() };
}
