import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { TERMINAL_WS_FRAME_MAX_BYTES } from "../../shared/limits.ts";
import { TerminalManagerError } from "../terminal/manager.ts";
import { keepAlive } from "../ws-keepalive.ts";
import { trackSocket, type UiCtx } from "./context.ts";
import { fail, idParam, MAX_CLIENT_ID_LENGTH, parseWithSchema } from "./http.ts";

const openRequest = z.strictObject({
  design: z.literal(true).optional(),
  folderId: z.number().int().positive().nullable().optional(),
  cols: z.number().optional(),
  rows: z.number().optional(),
  clientId: z.string().max(MAX_CLIENT_ID_LENGTH).optional(),
});

export function registerTerminalRoutes(routes: FastifyInstance, c: UiCtx): void {
  const manager = c.opts.terminals;
  if (!manager) return;
  routes.get("/api/pms/:id/terminals", async (req) => ({
    terminals: manager.list(idParam(req.params, "PM")), designAvailable: manager.designAvailable(),
  }));
  routes.post("/api/pms/:id/terminals", async (req, reply) => {
    const input = parseWithSchema(openRequest, req.body === undefined ? {} : req.body);
    try {
      return await manager.open(idParam(req.params, "PM"), input);
    } catch (err) {
      if (err instanceof TerminalManagerError) return fail(reply, err.code);
      throw err;
    }
  });
  type TerminalRequest = { Params: { id: string }; Querystring: { intent?: string } };
  routes.delete<TerminalRequest>("/api/terminals/:id", async (req, reply) => {
    const terminal = manager.get(req.params.id);
    if (!terminal) return fail(reply, "not_found");
    if (!!terminal.design !== (req.query.intent === "design")) return fail(reply, "conflict");
    if (req.query.intent === "switch" && !manager.designAvailable()) return fail(reply, "unavailable");
    return await manager.end(req.params.id) ? reply.code(204).send() : fail(reply, "not_found");
  });
  routes.get<TerminalRequest>("/api/terminals/:id/ws", { websocket: true }, (ws, req) => {
    if (!!manager.get(req.params.id)?.design !== (req.query.intent === "design")) {
      ws.close(1008, "Terminal type mismatch");
      return;
    }
    trackSocket(c, req, ws);
    keepAlive(ws, c.opts.wsHeartbeatMs, false);
    if (!manager.attach(req.params.id, {
      get bufferedAmount() { return ws.bufferedAmount; },
      get readyState() { return ws.readyState; },
      send: (data, flushed) => ws.send(data, flushed),
      close: (code, reason) => ws.close(code, reason),
      onMessage(fn) {
        const receive = (raw: Buffer, binary: boolean) => {
          if (binary || raw.length > TERMINAL_WS_FRAME_MAX_BYTES) ws.close(1009);
          else fn(raw.toString("utf8"));
        };
        ws.on("message", receive);
        return () => { ws.off("message", receive); };
      },
      onClose(fn) {
        ws.once("close", fn);
        return () => { ws.off("close", fn); };
      },
    })) ws.close(1008, "Unknown terminal");
  });
}
