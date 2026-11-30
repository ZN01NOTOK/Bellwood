import { open } from "node:fs/promises";
import { sendSafeFileStream, wantsPreview } from "./file-stream.ts";
import { Readable } from "node:stream";
import type { FastifyReply, FastifyRequest } from "fastify";
import {
  API_PATHS,
  MAX_CONCURRENT_UPLOADS,
  MAX_UPLOAD_BYTES,
  UPLOAD_BUSY_MESSAGE,
  UPLOAD_TOO_LARGE_MESSAGE,
  sentFileMime,
  type Attachment,
} from "../../shared/index.ts";
import { UploadError, resolveUpload, saveUpload } from "../uploads.ts";
import type { UiCtx } from "./context.ts";
import { fail } from "./http.ts";

async function sendStoredFile(req: FastifyRequest, reply: FastifyReply, file: Pick<Attachment, "name" | "path" | "size" | "mime">) {
  const handle = await open(file.path, "r");
  return sendSafeFileStream(req, reply, { ...file, handle, cacheControl: "private, max-age=3600" });
}

export function registerStoredFileRoutes(c: UiCtx): void {
  const { app } = c;
  const { uploadsDir, sentFilesDir } = c.opts;
  app.register(async (uploads) => {
    uploads.removeAllContentTypeParsers();
    uploads.addContentTypeParser("*", (_req, payload, done) => done(null, payload));

    let activeUploads = 0;
    uploads.addHook("onRequest", async (req, reply) => {
      if (req.method !== "POST") return;
      if (activeUploads >= MAX_CONCURRENT_UPLOADS) return fail(reply, "busy", UPLOAD_BUSY_MESSAGE);
      activeUploads++;
      reply.raw.once("close", () => {
        activeUploads--;
      });
    });

    uploads.post(API_PATHS.uploads, async (req, reply) => {
      if (Number(req.headers["content-length"]) > MAX_UPLOAD_BYTES) {
        reply.header("connection", "close");
        throw new UploadError(413, UPLOAD_TOO_LARGE_MESSAGE);
      }
      const { name } = req.query as { name?: unknown };
      return saveUpload(uploadsDir, typeof name === "string" ? name : "", req.body instanceof Readable ? req.body : Buffer.alloc(0));
    });

    // Wildcard because Fastify caps named params at 100 characters and long file names would 404.
    uploads.get("/api/uploads/:id/*", async (req, reply) => {
      const attachment = resolveUpload(uploadsDir, String((req.params as { id?: unknown }).id ?? ""));
      if (attachment === null) return fail(reply, "not_found");
      const mime = wantsPreview(req) ? sentFileMime(attachment.name) : attachment.mime;
      return sendStoredFile(req, reply, { ...attachment, mime });
    });
  });

  app.get("/api/sent-files/:id/*", async (req, reply) => {
    const copy = resolveUpload(sentFilesDir, String((req.params as { id?: unknown }).id ?? ""));
    if (copy === null) return fail(reply, "not_found");
    return sendStoredFile(req, reply, { ...copy, mime: sentFileMime(copy.name) });
  });
}
