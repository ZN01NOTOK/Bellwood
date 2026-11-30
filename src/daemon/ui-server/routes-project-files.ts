import { homedir } from "node:os";
import { dirname } from "node:path";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { isLoopbackAddress, previewKindOf } from "../../shared/index.ts";
import { OpenNotAllowed, performFileAction } from "../open-file.ts";
import { createProjectFilesService, ProjectFilesError, type ProjectFilesService } from "../project-files.ts";
import { clientAddress, type UiCtx } from "./context.ts";
import { contentSecurityPolicyFor, sendSafeFileStream } from "./file-stream.ts";
import { codeOfStatus, fail } from "./http.ts";

function positive(raw: unknown): number {
  const id = typeof raw === "string" && /^\d+$/u.test(raw) ? Number(raw) : raw;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) throw new ProjectFilesError("invalid", 400, "Invalid identifier");
  return id;
}

function stringField(raw: unknown): string {
  if (typeof raw !== "string") throw new ProjectFilesError("invalid", 400, "Invalid file request");
  return raw;
}

export function registerProjectFileRoutes(app: FastifyInstance, c: UiCtx, injected?: ProjectFilesService): void {
  const service = injected ?? createProjectFilesService({ ledger: c.ledger, dataHome: dirname(c.opts.uploadsDir), userHome: homedir() });
  if (!injected) app.addHook("preClose", async () => service.close());
  const handle = (work: (req: FastifyRequest, reply: FastifyReply, pmId: number, signal: AbortSignal) => Promise<unknown>) =>
    async (req: FastifyRequest, reply: FastifyReply) => {
      const controller = new AbortController();
      const abort = () => controller.abort();
      reply.raw.once("close", abort);
      reply.header("cache-control", "private, no-store").header("x-content-type-options", "nosniff")
        .header("content-security-policy", contentSecurityPolicyFor("", false));
      try {
        return await work(req, reply, positive((req.params as Record<string, unknown>).pmId), controller.signal);
      } catch (error) {
        if (error instanceof ProjectFilesError) return fail(reply, codeOfStatus(error.statusCode));
        return fail(reply, error instanceof OpenNotAllowed ? "forbidden" : "not_found");
      } finally { reply.raw.off("close", abort); }
    };
  const base = "/api/pms/:pmId/files";
  app.get(base + "/list", handle(async (req, _reply, pmId, signal) => {
    const q = req.query as Record<string, unknown>;
    return service.listDir({ pmId, folderId: positive(q.folderId), relPath: stringField(q.path), cursor: q.cursor === undefined ? null : stringField(q.cursor), signal });
  }));
  app.get(base + "/search", handle(async (req, _reply, pmId, signal) => {
    const q = req.query as Record<string, unknown>;
    return service.searchFiles({ pmId, folderId: q.folderId === undefined ? null : positive(q.folderId), query: stringField(q.q), signal });
  }));
  app.get(base + "/content", handle(async (req, reply, pmId, signal) => {
    const q = req.query as Record<string, unknown>;
    const file = await service.openFile({ pmId, folderId: positive(q.folderId), relPath: stringField(q.path), signal });
    const kind = previewKindOf(file.name, file.mime);
    const mime = file.isBinary && ["code", "markdown", "csv", "html"].includes(kind) ? "application/octet-stream" : file.mime;
    return sendSafeFileStream(req, reply, { ...file, mime });
  }));
  app.post(base + "/action/:action", handle(async (req, _reply, pmId, signal) => {
    const act = (req.params as Record<string, unknown>).action;
    if (!c.serverInfo.fileActions || !isLoopbackAddress(clientAddress(c, req)) || (act !== "reveal" && act !== "open")) {
      throw new ProjectFilesError("forbidden", 403, "Desktop action unavailable");
    }
    const body = req.body as Record<string, unknown> | null;
    const target = await service.resolveActionTarget({ pmId, folderId: positive(body?.folderId), relPath: stringField(body?.relPath), signal });
    return performFileAction(act, { original: target.realPath, name: target.name, copy: null, isAllowed: real => real === target.realPath }, c.runOpen);
  }));
}
