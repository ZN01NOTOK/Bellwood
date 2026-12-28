import { z } from "zod";
import {
  AGENT_VENDORS,
  ATTACHMENTS_TOO_MANY_MESSAGE,
  HEALTH_MODULES,
  LedgerRequestError,
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_DECISION_CHOICE_CHARS,
  MAX_DECISION_NOTE_CHARS,
  MAX_MESSAGE_BYTES,
  MAX_MODEL_CHARS,
  MAX_PATH_BYTES,
  MAX_PERSONA_BYTES,
  MAX_REASON_CHARS,
  MAX_VENDOR_SYNC_KEY_CHARS,
  MAX_VENDOR_SYNC_MCP_ITEMS,
  MAX_VENDOR_SYNC_SKILL_ITEMS,
  MEMORY_ENV_MAX_VARS,
  PM_CAPABILITY_PATCH_MAX_KEYS,
  PROVIDER_API_KEY_MAX_CHARS,
  PROVIDER_AUTH_INPUT_MAX_CHARS,
  ROUTER_COMMAND_MAX_CHARS,
  ROUTER_COMMAND_RETRY_ID_MAX_CHARS,
  isJellyColorId,
  isPmFruit,
  isValidCapabilityKey,
  normalizeName,
  type AgentVendor,
  type ContinueTurnRequest,
  type CreatePmInput,
  type CreateWorkerRoleRequest,
  type EditPersonaRequest,
  type FallbackChoice,
  type JellyColorId,
  type CapabilitiesPatch,
  type PmFallbackChoice,
  type PmFruit,
  type PmLookRequest,
  type PmPinRequest,
  type PutFallbackRequest,
  type PutMemoryEnvRequest,
  type PutPmFallbackRequest,
  type RetryMessageRequest,
  type UpdateWorkerRoleRequest,
  type WorkerPick,
} from "../../shared/index.ts";
import { workerPickSchema } from "../../shared/worker-pick-schema.ts";
import { HttpError, MAX_CLIENT_ID_LENGTH, boundedBytesSchema, boundedCharsSchema, parseWithSchema } from "./http.ts";

const nameSchema = z.string().refine((s) => normalizeName(s) !== null, "invalid name");
const vendorSchema = z.enum(AGENT_VENDORS);
const optionalSettingSchema = (what: string) => boundedCharsSchema(MAX_MODEL_CHARS, what).nullable();

const pmCapabilitiesStartSchema = z.discriminatedUnion("from", [
  z.object({ from: z.literal("default") }).strict(),
  z.object({ from: z.literal("pm"), pmId: z.number().int().positive() }).strict(),
]);

const pmFruitSchema = z.string().refine(isPmFruit, "unknown fruit").transform((s) => s as PmFruit);
const jellyColorSchema = z.string().refine(isJellyColorId, "unknown color").transform((s) => s as JellyColorId);

const pmLookBodySchema = z.object({ fruit: pmFruitSchema.nullable(), color: jellyColorSchema.nullable() }).strict();

export function parsePmLookBody(body: unknown): PmLookRequest {
  return parseWithSchema(pmLookBodySchema, body);
}

const pmPinBodySchema = z.object({ pinned: z.boolean() }).strict();

export function parsePmPinBody(body: unknown): PmPinRequest {
  return parseWithSchema(pmPinBodySchema, body);
}

const fallbackChoiceSchema: z.ZodType<FallbackChoice> = z.union([vendorSchema, z.literal("off")]);
const pmFallbackChoiceSchema: z.ZodType<PmFallbackChoice> = z.union([vendorSchema, z.literal("off"), z.literal("default")]);
const putFallbackBodySchema = z.object({ vendor: fallbackChoiceSchema }).strict();
const putPmFallbackBodySchema = z.object({ vendor: pmFallbackChoiceSchema }).strict();
const turnResumeBodySchema = z.object({ vendor: vendorSchema.optional() }).strict();

export function parsePutFallbackBody(body: unknown): PutFallbackRequest {
  return parseWithSchema(putFallbackBodySchema, body);
}

export function parsePutPmFallbackBody(body: unknown): PutPmFallbackRequest {
  return parseWithSchema(putPmFallbackBodySchema, body);
}

export function parseTurnResumeBody(body: unknown): RetryMessageRequest & ContinueTurnRequest {
  if (body === undefined || body === null) return {};
  const raw = parseWithSchema(turnResumeBodySchema, body);
  return raw.vendor === undefined ? {} : { vendor: raw.vendor };
}

const createPmBodySchema = z
  .object({
    claudeCodeModeBootId: z.uuidv4().optional(),
    name: nameSchema,
    // Clients from before PM modes were removed (including the release fixture script) still send this; it is ignored.
    mode: z.enum(["manage_only", "hands_on"]).optional(),
    persona: boundedBytesSchema(MAX_PERSONA_BYTES, "persona"),
    vendor: vendorSchema.optional(),
    defaultModel: optionalSettingSchema("defaultModel").optional(),
    effort: optionalSettingSchema("effort").optional(),
    folder: boundedBytesSchema(MAX_PATH_BYTES, "folder")
      .refine((s) => s.trim() !== "" && !s.includes("\u0000"), "folder must be a non-empty path")
      .optional(),
    capabilities: pmCapabilitiesStartSchema.optional(),
    look: z.object({ fruit: pmFruitSchema, color: jellyColorSchema }).strict().optional(),
  })
  .strict();

export function parseCreatePmBody(body: unknown, instanceId: string): CreatePmInput {
  const raw = parseWithSchema(createPmBodySchema, body);
  if (raw.claudeCodeModeBootId !== undefined && raw.claudeCodeModeBootId !== instanceId) {
    throw new LedgerRequestError("conflict", "The computer changed or restarted. Wait for it to reconnect, then confirm Code Mode again.");
  }
  return {
    ...(raw.claudeCodeModeBootId ? { claudeCodeMode: true } : {}),
    name: raw.name,
    persona: raw.persona,
    ...(raw.vendor !== undefined ? { vendor: raw.vendor } : {}),
    ...(raw.defaultModel !== undefined ? { defaultModel: raw.defaultModel } : {}),
    ...(raw.effort !== undefined ? { effort: raw.effort } : {}),
    ...(raw.folder !== undefined ? { folder: raw.folder } : {}),
    ...(raw.capabilities !== undefined ? { capabilities: raw.capabilities } : {}),
    ...(raw.look !== undefined ? { look: raw.look } : {}),
  };
}

const capabilitiesPatchBodySchema = z
  .object({
    set: z
      .record(
        z.string().refine((k) => isValidCapabilityKey(k), "invalid capability key"),
        z.boolean().nullable(),
      )
      .refine((rec) => Object.keys(rec).length > 0, "set must not be empty")
      .refine(
        (rec) => Object.keys(rec).length <= PM_CAPABILITY_PATCH_MAX_KEYS,
        `at most ${PM_CAPABILITY_PATCH_MAX_KEYS} capability keys`,
      ),
  })
  .strict();

export function parseCapabilitiesPatchBody(body: unknown): CapabilitiesPatch {
  return parseWithSchema(capabilitiesPatchBodySchema, body);
}

export const putProjectSetupCommandBodySchema = z.object({ command: z.string().nullable() }).strict();

const editPersonaBodySchema = z
  .object({
    text: boundedBytesSchema(MAX_PERSONA_BYTES, "text").optional(),
    vendor: vendorSchema.optional(),
    model: optionalSettingSchema("model").optional(),
    effort: optionalSettingSchema("effort").optional(),
    reason: boundedCharsSchema(MAX_REASON_CHARS, "reason").optional(),
  })
  .strict()
  .refine(
    (v) => v.text !== undefined || v.vendor !== undefined || v.model !== undefined || v.effort !== undefined,
    "one of text, vendor, model, effort is required",
  );

export function parseEditPersonaBody(body: unknown): EditPersonaRequest {
  const raw = parseWithSchema(editPersonaBodySchema, body);
  return {
    ...(raw.text !== undefined ? { text: raw.text } : {}),
    ...(raw.vendor !== undefined ? { vendor: raw.vendor } : {}),
    ...(raw.model !== undefined ? { model: raw.model } : {}),
    ...(raw.effort !== undefined ? { effort: raw.effort } : {}),
    ...(raw.reason !== undefined ? { reason: raw.reason } : {}),
  };
}

const postMessageBodySchema = z.object({
  clientId: z.string().min(1).max(MAX_CLIENT_ID_LENGTH),
  text: z.string(),
  attachmentIds: z.array(z.string()).optional(),
  workerPick: workerPickSchema.optional(),
});

export function parsePostBody(body: unknown): { clientId: string; text: string; attachmentIds: string[]; workerPick?: WorkerPick } {
  const { clientId, text, attachmentIds: rawIds, workerPick } = parseWithSchema(postMessageBodySchema, body);
  const ids = [...new Set(rawIds ?? [])];
  if (ids.length > MAX_ATTACHMENTS_PER_MESSAGE) throw new LedgerRequestError("invalid", ATTACHMENTS_TOO_MANY_MESSAGE);
  if (text.trim().length === 0 && ids.length === 0) throw new HttpError(400, "text must not be empty");
  if (Buffer.byteLength(text, "utf8") > MAX_MESSAGE_BYTES) {
    throw new HttpError(400, `text must be at most ${MAX_MESSAGE_BYTES} bytes`);
  }
  return { clientId, text, attachmentIds: ids, ...(workerPick !== undefined ? { workerPick } : {}) };
}

export const emptyObjectBodySchema = z.object({}).strict();
export const dismissHealthBodySchema = z
  .object({
    module: z.enum(HEALTH_MODULES),
    vendor: vendorSchema.nullable().optional(),
  })
  .strict()
  .refine((v) => v.module === "driver" || v.vendor == null, "vendor is only allowed for driver health");
export const addTriggerQuerySchema = z.object({ clientId: z.string().min(1).max(MAX_CLIENT_ID_LENGTH).optional() });
export const addTriggerBodySchema = z
  .object({ name: z.string(), body: z.string(), daily: z.string().optional(), everyMinutes: z.number().optional() })
  .strict();
export const setTriggerEnabledBodySchema = z.object({ enabled: z.boolean(), toggleVersion: z.hex().length(64).optional() }).strict();
export const putMemoryFileBodySchema = z.object({ content: z.string(), createOnly: z.boolean().optional() }).strict();

const memoryEnvEntrySchema = z.object({ key: z.string(), value: z.string() }).strict();
const putMemoryEnvBodySchema = z
  .object({
    entries: z.array(memoryEnvEntrySchema).max(MEMORY_ENV_MAX_VARS * 4),
  })
  .strict();

export function parsePutMemoryEnvBody(body: unknown): PutMemoryEnvRequest {
  return parseWithSchema(putMemoryEnvBodySchema, body);
}

const createWorkerRoleBodySchema = z
  .object({
    name: z.string(),
    summary: z.string(),
    text: boundedBytesSchema(MAX_PERSONA_BYTES, "text").optional(),
    reason: boundedCharsSchema(MAX_REASON_CHARS, "reason").optional(),
  })
  .strict();

export function parseCreateWorkerRoleBody(body: unknown): CreateWorkerRoleRequest {
  const raw = parseWithSchema(createWorkerRoleBodySchema, body);
  return {
    name: raw.name,
    summary: raw.summary,
    ...(raw.text !== undefined ? { text: raw.text } : {}),
    ...(raw.reason !== undefined ? { reason: raw.reason } : {}),
  };
}

const updateWorkerRoleBodySchema = z
  .object({
    name: z.string().optional(),
    summary: z.string().optional(),
    text: boundedBytesSchema(MAX_PERSONA_BYTES, "text").optional(),
    reason: boundedCharsSchema(MAX_REASON_CHARS, "reason").optional(),
  })
  .strict()
  .refine(
    (v) => v.name !== undefined || v.summary !== undefined || v.text !== undefined,
    "one of name, summary, text is required",
  );

export function parseUpdateWorkerRoleBody(body: unknown): UpdateWorkerRoleRequest {
  const raw = parseWithSchema(updateWorkerRoleBodySchema, body);
  return {
    ...(raw.name !== undefined ? { name: raw.name } : {}),
    ...(raw.summary !== undefined ? { summary: raw.summary } : {}),
    ...(raw.text !== undefined ? { text: raw.text } : {}),
    ...(raw.reason !== undefined ? { reason: raw.reason } : {}),
  };
}

export const optionalRoleReasonBodySchema = z
  .object({
    reason: boundedCharsSchema(MAX_REASON_CHARS, "reason").optional(),
  })
  .strict();
export const pickFolderBodySchema = z.object({ startDir: boundedBytesSchema(MAX_PATH_BYTES, "startDir").optional() }).strict();
export const desktopWindowMinSizeBodySchema = z
  .object({
    width: z.number().finite().positive(),
    height: z.number().finite().positive(),
  })
  .strict();
export const pushUnsubscribeBodySchema = z.object({ endpoint: z.string() });

export const resolveRouterItemBodySchema = z.union([
  z.object({ action: z.literal("archive") }).strict(),
  z
    .object({
      clientId: z.string().min(1).max(MAX_CLIENT_ID_LENGTH),
      optionIndex: z.number().int().nonnegative().nullable().optional(),
      choice: boundedCharsSchema(MAX_DECISION_CHOICE_CHARS, "choice").nullable().optional(),
      note: boundedCharsSchema(MAX_DECISION_NOTE_CHARS, "note").optional(),
    })
    .strict(),
]);

export const decideRouterItemBodySchema = z
  .object({
    clientId: z.string().min(1).max(MAX_CLIENT_ID_LENGTH),
    optionIndex: z.number().int().nonnegative().nullable().optional(),
    choice: boundedCharsSchema(MAX_DECISION_CHOICE_CHARS, "choice").nullable().optional(),
    note: boundedCharsSchema(MAX_DECISION_NOTE_CHARS, "note").optional(),
  })
  .strict();

const retryIdSchema = z
  .string()
  .min(1)
  .max(ROUTER_COMMAND_RETRY_ID_MAX_CHARS)
  .refine((s) => s.trim() !== "", "retryId must not be empty");

export const retryRouterCommandBodySchema = z
  .object({
    retryId: retryIdSchema,
    fromRetryId: retryIdSchema.nullable(),
  })
  .strict();

export const postRouterCommandBodySchema = z
  .object({
    clientId: z.string().min(1).max(MAX_CLIENT_ID_LENGTH),
    text: boundedCharsSchema(ROUTER_COMMAND_MAX_CHARS, "text"),
    attachmentIds: z.array(z.string().min(1).max(100)).max(MAX_ATTACHMENTS_PER_MESSAGE).optional(),
    target: z
      .object({
        deviceId: z.string().max(200).optional(),
        pmId: z.number().int().positive().optional(),
        projectId: z.number().int().positive().optional(),
      })
      .strict()
      .optional(),
    routerOnly: z.boolean().optional(),
  })
  .strict();

export const updateRouterSettingsBodySchema = z
  .object({
    vendor: vendorSchema.nullable(),
    model: optionalSettingSchema("model"),
    effort: optionalSettingSchema("effort"),
  })
  .strict();

export const decideTaskNodeBodySchema = z
  .object({
    clientId: z.string().min(1).max(MAX_CLIENT_ID_LENGTH),
    askMessageId: z.number().int().positive().optional(),
    choice: boundedCharsSchema(MAX_DECISION_CHOICE_CHARS, "choice").nullable().optional(),
    note: boundedCharsSchema(MAX_DECISION_NOTE_CHARS, "note").nullable().optional(),
  })
  .strict();

export const skipTaskNodeBodySchema = z
  .object({
    reason: boundedCharsSchema(MAX_DECISION_NOTE_CHARS, "reason").optional(),
  })
  .strict();

export const cancelTaskGraphBodySchema = z
  .object({
    reason: boundedCharsSchema(MAX_DECISION_NOTE_CHARS, "reason").optional(),
  })
  .strict();

const syncItemKeySchema = boundedCharsSchema(MAX_VENDOR_SYNC_KEY_CHARS, "key").refine(
  (s) => s.trim() !== "" && !s.includes("\u0000"),
  "key must not be empty",
);

const vendorSyncBindingSchema = z.object({
  app: syncItemKeySchema.optional(),
  vendors: z.array(vendorSchema).min(1).max(AGENT_VENDORS.length),
}).strict();

export const vendorSyncChoiceBodySchema = z.object({
  kind: z.enum(["mcp", "skill"]),
  key: syncItemKeySchema,
  choice: z.enum(["sync", "skip"]),
  boundTo: vendorSyncBindingSchema.optional(),
}).strict();

export const vendorSyncApplyBodySchema = z
  .object({
    selectedMcpKeys: z.array(syncItemKeySchema).max(MAX_VENDOR_SYNC_MCP_ITEMS),
    removeMcpKeys: z.array(syncItemKeySchema).max(MAX_VENDOR_SYNC_MCP_ITEMS),
    selectedSkillKeys: z.array(syncItemKeySchema).max(MAX_VENDOR_SYNC_SKILL_ITEMS),
    removeSkillKeys: z.array(syncItemKeySchema).max(MAX_VENDOR_SYNC_SKILL_ITEMS),
    confirmedHostBound: z.array(z.object({ key: syncItemKeySchema, boundTo: vendorSyncBindingSchema }).strict()).max(MAX_VENDOR_SYNC_MCP_ITEMS).optional(),
    confirmedHostBoundMcpKeys: z.array(syncItemKeySchema).max(MAX_VENDOR_SYNC_MCP_ITEMS).optional(),
  })
  .strict();

export const providerCancelJobBodySchema = z
  .object({
    jobId: z.string().min(1).max(128),
  })
  .strict();

export const providerStartAuthBodySchema = z
  .object({
    methodId: z.string().min(1).max(64),
    variantId: z.string().min(1).max(64).optional(),
    targetId: z.string().min(1).max(64).optional(),
    remoteHint: z.boolean().optional(),
  })
  .strict();

export const providerSubmitAuthBodySchema = z
  .object({
    flowId: z.string().min(1).max(128),
    input: boundedCharsSchema(PROVIDER_AUTH_INPUT_MAX_CHARS, "input").refine(
      (s) => s.trim() !== "",
      "input must not be empty",
    ),
  })
  .strict();

export const providerCancelAuthBodySchema = z
  .object({
    flowId: z.string().min(1).max(128),
    onlyIfWaiting: z.boolean().optional(),
  })
  .strict();

export const providerSaveApiKeyBodySchema = z
  .object({
    targetId: z.string().min(1).max(64).optional(),
    apiKey: boundedCharsSchema(PROVIDER_API_KEY_MAX_CHARS, "apiKey").refine(
      (s) => s.trim() !== "",
      "apiKey must not be empty",
    ),
  })
  .strict();

export const providerLogoutBodySchema = z
  .object({
    targetId: z.string().min(1).max(64).optional(),
  })
  .strict();

export const selfReloadBodySchema = z.object({ build: z.boolean().optional() }).strict();
