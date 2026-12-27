import type { FastifyInstance } from "fastify";
import { createHash } from "node:crypto";
import type { TerminalSessionSummary } from "../../shared/terminal.ts";
import { z } from "zod";
import { TERMINAL_WS_FRAME_MAX_BYTES } from "../../shared/limits.ts";
import { TerminalManagerError } from "../terminal/manager.ts";
import { keepAlive } from "../ws-keepalive.ts";
import { trackSocket, type UiCtx } from "./context.ts";
import { fail, idParam, MAX_CLIENT_ID_LENGTH, parseWithSchema } from "./http.ts";

const designTarget = z.strictObject({
  bootId: z.string(), pmId: z.number().int().positive(), folderId: z.number().int().positive(), key: z.string().length(64),
});
const openRequest = z.union([z.strictObject({
  folderId: z.number().int().positive().nullable().optional(),
  cols: z.number().optional(),
  rows: z.number().optional(),
  clientId: z.string().max(MAX_CLIENT_ID_LENGTH).optional(),
}), z.strictObject({ design: designTarget, clientId: z.string().min(1).max(MAX_CLIENT_ID_LENGTH) }),
z.strictObject({ design: designTarget, switchFrom: z.string().min(1).max(MAX_CLIENT_ID_LENGTH) })]);

export function registerTerminalRoutes(routes: FastifyInstance, c: UiCtx): void {
  const manager = c.opts.terminals;
  if (!manager) return;
  const bootId = c.instanceId;
  const key = (pmId: number, folderId: number, cwd: string) =>
    createHash("sha256").update(JSON.stringify([bootId, pmId, folderId, cwd])).digest("hex");
  const describe = (terminal: TerminalSessionSummary) => {
    const { pmId, folderId, cwd } = terminal;
    return folderId === null ? terminal : { ...terminal, designTarget: { bootId, pmId, folderId, key: key(pmId, folderId, cwd) } };
  };
  routes.get<{ Querystring: { clientId?: string } }>("/api/pms/:id/terminals", async (req) => {
    const pmId = idParam(req.params, "PM");
    const clientId = req.query.clientId;
    return {
      terminals: manager.list(pmId).map(describe), designAvailable: manager.designAvailable(), bootId,
      recovering: manager.recovering(pmId),
      ...(typeof clientId === "string" && { receiptId: manager.receipt(pmId, clientId) }),
    };
  });
  routes.post("/api/pms/:id/terminals", async (req, reply) => {
    const input = parseWithSchema(openRequest, req.body === undefined ? {} : req.body);
    try {
      const pmId = idParam(req.params, "PM");
      if ("design" in input) {
        const target = input.design;
        if (target.bootId !== bootId || target.pmId !== pmId) return fail(reply, "conflict");
        const cwd = manager.designDirectory(pmId, target.folderId);
        if (!cwd || target.key !== key(pmId, target.folderId, cwd)) return fail(reply, "conflict");
        if ("switchFrom" in input) {
          const old = manager.get(input.switchFrom);
          if (!old) return fail(reply, "not_found");
          if (old.design || old.pmId !== pmId || old.folderId !== target.folderId || old.cwd !== cwd) return fail(reply, "conflict");
          if (!manager.designAvailable()) return fail(reply, "unavailable");
          return await manager.end(old.id) ? reply.code(204).send() : fail(reply, "not_found");
        }
      }
      const result = await manager.open(pmId, "design" in input
        ? { design: true, folderId: input.design.folderId, clientId: input.clientId } : input);
      return { ...result, terminal: describe(result.terminal) };
    } catch (err) {
      if (err instanceof TerminalManagerError) return fail(reply, err.code);
      throw err;
    }
  });
  type TerminalRequest = { Params: { id: string }; Querystring: { intent?: string; bootId?: string } };
  routes.delete<TerminalRequest>("/api/terminals/:id", async (req, reply) => {
    const terminal = manager.get(req.params.id);
    if (!terminal) return fail(reply, "not_found");
    if (!!terminal.design !== (req.query.intent === "design")) return fail(reply, "conflict");
    if (req.query.intent === "switch" || (terminal.design && req.query.bootId !== bootId)) return fail(reply, "conflict");
    return await manager.end(req.params.id) ? reply.code(204).send() : fail(reply, "not_found");
  });
  routes.get<TerminalRequest>("/api/terminals/:id/ws", { websocket: true }, (ws, req) => {
    if (!!manager.get(req.params.id)?.design !== (req.query.intent === "design") ||
      (req.query.intent === "design" && req.query.bootId !== bootId)) {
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
