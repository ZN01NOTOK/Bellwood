import type { FastifyInstance, FastifyReply } from "fastify";
import {
  API_PATHS,
  type ArchivePmResponse,
  type ContinueTurnResponse,
  type CreatePmResponse,
  type EditPersonaResponse,
  type MemoryEnvResponse,
  type MemoryFileResponse,
  type MemoryOwner,
  type MemoryTreeResponse,
  type PersonaResponse,
  type PickFolderResponse,
  type PmLookResponse,
  type PmPinResponse,
  type PutFallbackResponse,
  type PutMemoryEnvResponse,
  type PutMemoryFileResponse,
  type PutPmFallbackResponse,
  type RenewSessionResponse,
  type RetryMessageResponse,
  type TurnReplyView,
  type TriggerRecord,
  parseMemoryOwnerKey,
  triggerClockCommand,
} from "../../shared/index.ts";
import { triggerForUi } from "../trigger-ui.ts";
import type { UiCtx } from "./context.ts";
import { HttpError, fail, idParam, parseWithSchema } from "./http.ts";
import {
  addTriggerBodySchema,
  addTriggerQuerySchema,
  parseCreatePmBody,
  parseEditPersonaBody,
  parsePmLookBody,
  parsePmPinBody,
  parsePutFallbackBody,
  parseHandoverThreshold,
  parsePutMemoryEnvBody,
  parsePutPmFallbackBody,
  parseTurnResumeBody,
  pickFolderBodySchema,
  putMemoryFileBodySchema,
  setTriggerEnabledBodySchema,
} from "./schemas.ts";

type MemoryFileParams = { ownerKey?: unknown; "*"?: unknown };
const memoryFilePath = (params: MemoryFileParams) => (typeof params["*"] === "string" ? params["*"] : "");

function parseOwnerKeyParam(raw: unknown): MemoryOwner {
  if (typeof raw !== "string") throw new HttpError(400, "invalid memory owner");
  const owner = parseMemoryOwnerKey(raw);
  if (owner === null) throw new HttpError(400, "invalid memory owner");
  return owner;
}

function registerPersonaRoutes(routes: FastifyInstance, c: UiCtx): void {
  const { ledger } = c;

  routes.post(API_PATHS.pms, async (req, reply) => {
    const result = ledger.createPm(parseCreatePmBody(req.body));
    return reply.code(201).send({ pmId: result.pm.id, conversationId: result.conversation.id } satisfies CreatePmResponse);
  });

  routes.get("/api/pms/:id/persona", async (req): Promise<PersonaResponse> => {
    return ledger.getPersona(idParam(req.params, "pm id"));
  });

  routes.put("/api/pms/:id/persona", async (req): Promise<EditPersonaResponse> => {
    const pmId = idParam(req.params, "pm id");
    const result = ledger.editPersona(pmId, parseEditPersonaBody(req.body), { kind: "user" });
    return { changed: result.change !== null, persona: result.persona };
  });

  routes.put("/api/pms/:id/look", async (req): Promise<PmLookResponse> => {
    const pmId = idParam(req.params, "pm id");
    return { pm: ledger.setPmLook(pmId, parsePmLookBody(req.body)) };
  });

  routes.put("/api/pms/:id/pin", async (req): Promise<PmPinResponse> => {
    const pmId = idParam(req.params, "pm id");
    const pm = ledger.setPmPinned(pmId, parsePmPinBody(req.body).pinned);
    return { pm, bootId: c.instanceId, seq: ledger.currentChangeSeq() };
  });

  routes.put(API_PATHS.handoverThreshold, async (req) => ({ tokens: ledger.setHandoverThreshold(parseHandoverThreshold(req.body).tokens) }));
  routes.put(API_PATHS.fallback, async (req): Promise<PutFallbackResponse> => {
    return { vendor: ledger.setDefaultFallback(parsePutFallbackBody(req.body).vendor) };
  });

  routes.put("/api/pms/:id/fallback", async (req): Promise<PutPmFallbackResponse> => {
    const pmId = idParam(req.params, "pm id");
    return { pm: ledger.setPmFallback(pmId, parsePutPmFallbackBody(req.body).vendor) };
  });

  routes.post("/api/persona-changes/:id/revert", async (req): Promise<EditPersonaResponse> => {
    const result = ledger.revertPersonaChange(idParam(req.params, "persona change id"));
    return { changed: result.change !== null, persona: result.persona };
  });
}

function registerMemoryAndTriggerRoutes(routes: FastifyInstance, c: UiCtx): void {
  const { ledger } = c;
  routes.get("/api/memory/:ownerKey/files", async (req): Promise<MemoryTreeResponse> => {
    const owner = parseOwnerKeyParam((req.params as MemoryFileParams).ownerKey);
    return ledger.getMemoryTree(owner);
  });

  routes.get("/api/memory/:ownerKey/files/*", async (req): Promise<MemoryFileResponse> => {
    const params = req.params as MemoryFileParams;
    return ledger.getMemoryFile(parseOwnerKeyParam(params.ownerKey), memoryFilePath(params));
  });

  routes.put("/api/memory/:ownerKey/files/*", async (req): Promise<PutMemoryFileResponse> => {
    const params = req.params as MemoryFileParams;
    const raw = parseWithSchema(putMemoryFileBodySchema, req.body);
    return ledger.putMemoryFile(
      parseOwnerKeyParam(params.ownerKey),
      memoryFilePath(params),
      raw.content,
      raw.createOnly ? { createOnly: true } : undefined,
    );
  });

  routes.delete("/api/memory/:ownerKey/files/*", async (req, reply) => {
    const params = req.params as MemoryFileParams;
    ledger.deleteMemoryFile(parseOwnerKeyParam(params.ownerKey), memoryFilePath(params));
    return reply.code(204).send();
  });

  routes.get("/api/memory/:ownerKey/env", async (req, reply): Promise<MemoryEnvResponse> => {
    reply.header("cache-control", "no-store");
    const owner = parseOwnerKeyParam((req.params as MemoryFileParams).ownerKey);
    return { entries: ledger.getMemoryEnv(owner) };
  });

  routes.put("/api/memory/:ownerKey/env", async (req, reply): Promise<PutMemoryEnvResponse> => {
    reply.header("cache-control", "no-store");
    const owner = parseOwnerKeyParam((req.params as MemoryFileParams).ownerKey);
    const raw = parsePutMemoryEnvBody(req.body);
    return { entries: ledger.setMemoryEnv(owner, raw.entries) };
  });

  routes.post("/api/pms/:id/triggers", async (req, reply) => {
    const pmId = idParam(req.params, "pm id");
    const { name, body, daily, everyMinutes } = parseWithSchema(addTriggerBodySchema, req.body);
    const { clientId } = parseWithSchema(addTriggerQuerySchema, req.query);
    if ((daily === undefined) === (everyMinutes === undefined)) throw new HttpError(400, "每天几点和每隔多久要选一个");
    const on = triggerClockCommand(daily === undefined ? { everyMinutes: everyMinutes! } : { daily });
    return reply.code(201).send(triggerForUi(ledger.addTrigger(pmId, { name, on, body }, clientId)));
  });

  routes.put("/api/triggers/:id", async (req): Promise<TriggerRecord> => {
    const raw = parseWithSchema(setTriggerEnabledBodySchema, req.body);
    return triggerForUi(ledger.setTriggerEnabled(idParam(req.params, "trigger id"), raw.enabled, raw.toggleVersion));
  });

  routes.delete("/api/triggers/:id", async (req, reply) => {
    ledger.removeTrigger(idParam(req.params, "trigger id"));
    return reply.code(204).send();
  });
}

export function registerPmRoutes(routes: FastifyInstance, c: UiCtx): void {
  const { ledger } = c;
  registerPersonaRoutes(routes, c);
  registerMemoryAndTriggerRoutes(routes, c);

  routes.post(API_PATHS.pickFolder, async (req): Promise<PickFolderResponse> => {
    const raw = parseWithSchema(pickFolderBodySchema, req.body ?? {});
    return { path: await c.folderPicker.pick(raw.startDir) };
  });

  routes.post("/api/pms/:id/renew-session", async (req, reply) => {
    const result = ledger.renewSession(idParam(req.params, "pm id"));
    return reply.code(202).send({ handoverId: result.handoverId } satisfies RenewSessionResponse);
  });

  routes.post("/api/pms/:id/archive", async (req): Promise<ArchivePmResponse> => {
    const pmId = idParam(req.params, "pm id");
    return { pm: ledger.archivePm(pmId) };
  });

  routes.post("/api/pms/:id/unarchive", async (req): Promise<ArchivePmResponse> => {
    const pmId = idParam(req.params, "pm id");
    return { pm: ledger.unarchivePm(pmId) };
  });

  routes.get("/api/messages/:id/turn-reply", async (req, reply): Promise<TurnReplyView | FastifyReply> => {
    const view = ledger.turnReplyOf(idParam(req.params, "message id"));
    return view === null ? fail(reply, "not_found") : view;
  });

  routes.post("/api/messages/:id/retry", async (req, reply) => {
    const { vendor } = parseTurnResumeBody(req.body);
    const result = ledger.retryMessage(idParam(req.params, "message id"), vendor);
    return reply.code(202).send({ messageId: result.messageId } satisfies RetryMessageResponse);
  });

  routes.post("/api/turns/:id/continue", async (req, reply) => {
    const { vendor } = parseTurnResumeBody(req.body);
    const result = ledger.continueTurn(idParam(req.params, "turn id"), vendor);
    return reply.code(202).send({ messageId: result.messageId } satisfies ContinueTurnResponse);
  });
}
