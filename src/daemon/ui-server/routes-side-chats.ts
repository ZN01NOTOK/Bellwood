import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { ATTACHMENTS_MISSING_MESSAGE, LedgerRequestError, MAX_ATTACHMENTS_PER_MESSAGE, MAX_MESSAGE_BYTES, MAX_WORKER_TITLE_CHARS, SIDE_CHAT_RETURN_MAX_CHARS } from "../../shared/index.ts";
import { resolveUpload } from "../uploads.ts";
import type { UiCtx } from "./context.ts";
import { boundedBytesSchema, boundedCharsSchema, idParam, MAX_CLIENT_ID_LENGTH, parseWithSchema } from "./http.ts";

const clientId = z.string().trim().min(1).max(MAX_CLIENT_ID_LENGTH);
const title = boundedCharsSchema(MAX_WORKER_TITLE_CHARS, "title");
const start = z.object({
  clientId, title: title.optional(), initialText: boundedBytesSchema(MAX_MESSAGE_BYTES, "initialText").optional(),
  attachmentIds: z.array(z.string()).max(MAX_ATTACHMENTS_PER_MESSAGE).optional(),
}).strict();
const send = z.object({ clientId, throughMessageId: z.number().int().nonnegative().optional(), summary: boundedCharsSchema(SIDE_CHAT_RETURN_MAX_CHARS, "summary"), endAfterSend: z.boolean().default(true) }).strict();
const rename = z.object({ title }).strict();

export function registerSideChatRoutes(routes: FastifyInstance, c: UiCtx): void {
  routes.post("/api/pms/:id/side-chats", async req => {
    const input = parseWithSchema(start, req.body);
    const attachments = [...new Set(input.attachmentIds)].map(id => {
      const attachment = resolveUpload(c.opts.uploadsDir, id);
      if (!attachment) throw new LedgerRequestError("invalid", ATTACHMENTS_MISSING_MESSAGE);
      return attachment;
    });
    return c.ledger.startSideChat({ pmId: idParam(req.params, "pm id"), clientId: input.clientId, attachments,
      ...(input.initialText === undefined ? {} : { initialText: input.initialText }), ...(input.title === undefined ? {} : { title: input.title }) });
  });
  routes.post("/api/conversations/:id/side-chat/draft-summary", async req => c.ledger.draftSideChatSummary(idParam(req.params, "conversation id")));
  routes.post("/api/conversations/:id/return-to-pm", async req => c.ledger.returnSideChatToPm({
    conversationId: idParam(req.params, "conversation id"), ...parseWithSchema(send, req.body),
  }));
  routes.patch("/api/conversations/:id/title", async req => c.ledger.renameSideChat(idParam(req.params, "conversation id"), parseWithSchema(rename, req.body).title));
}
