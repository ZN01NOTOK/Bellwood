import type { FastifyInstance, FastifyRequest } from "fastify";
import type { WebSocket } from "ws";
import { resolveChangeStreamRequest } from "../../shared/change-stream.ts";
import { API_PATHS, WS_CLIENT_MESSAGE_MAX_CHARS, type ReplayProbeMessage, type ReplayReadyMessage, type WsClientMessage, type WsServerMessage } from "../../shared/index.ts";
import { triggerForUi } from "../trigger-ui.ts";
import { keepAlive } from "../ws-keepalive.ts";
import { peerOf, sessionOf, trackSocket, type UiCtx } from "./context.ts";

const onceClosed = (socket: WebSocket, fn: () => void) => {
  socket.once("close", fn);
  socket.once("error", fn);
};

function parseClientFrame(data: Buffer): WsClientMessage | ReplayProbeMessage | null {
  // Bound decoding before allocation at the maximum UTF-8 bytes per UTF-16 code unit.
  if (data.length > 3 * WS_CLIENT_MESSAGE_MAX_CHARS) return null;
  const text = data.toString("utf8");
  if (text.length > WS_CLIENT_MESSAGE_MAX_CHARS) return null;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null) return null;
  const { type, id, visible, deviceId, conversationId } = value as Record<string, unknown>;
  if (type === "replay.probe" && typeof id === "number" && Number.isSafeInteger(id) && id > 0) return { type, id };
  if (type !== "presence" || typeof visible !== "boolean") return null;
  if (deviceId !== null && typeof deviceId !== "string") return null;
  if (conversationId !== null && !(typeof conversationId === "number" && Number.isSafeInteger(conversationId) && conversationId > 0)) return null;
  return { type, visible, deviceId, conversationId };
}

function attachClientFrames(c: UiCtx, socket: WebSocket, req: FastifyRequest, ready: (id: number) => void): void {
  const presence = sessionOf(c, req) === undefined ? undefined : c.opts.push?.presence;
  socket.on("message", (data: Buffer, isBinary: boolean) => {
    if (isBinary) return;
    const message = parseClientFrame(data);
    if (message?.type === "replay.probe") ready(message.id);
    if (message?.type === "presence") presence?.report(socket, message);
  });
  if (presence) onceClosed(socket, () => presence.remove(socket));
}

function catchUp(c: UiCtx, socket: WebSocket, req: FastifyRequest, since: number, send: (message: WsServerMessage) => void, unsubscribe: () => void): void {
  try {
    const result = c.ledger.changesSince(since);
    if (result.kind === "resync") return send({ type: "resync" });
    for (const change of result.changes) send(change);
  } catch (err) {
    req.log.error({ err }, "ui-server websocket catch-up failed");
    unsubscribe();
    socket.close(1011, "internal_error");
  }
}

export function registerWsRoute(routes: FastifyInstance, c: UiCtx): void {
  routes.get(API_PATHS.ws, { websocket: true }, (socket, req) => {
    // injectWS requests have no req.query, so parse the URL directly.
    const streamRequest = resolveChangeStreamRequest(new URL(req.url, "http://localhost").searchParams, c.instanceId);
    const isPeerSocket = peerOf(c, req) !== undefined;
    const send = (message: WsServerMessage | ReplayReadyMessage) => {
      if (socket.readyState !== socket.OPEN) return;
      const outgoing = message.type === "trigger.updated"
        ? { ...message, data: { trigger: triggerForUi(message.data.trigger) } }
        : message;
      socket.send(JSON.stringify(outgoing));
    };
    c.wsSenders.add(send);
    onceClosed(socket, () => c.wsSenders.delete(send));
    // The ledger is synchronous, so nothing can land between subscribe and backfill; each change is sent once in seq order.
    const unsubscribe = c.ledger.onChange(send);
    onceClosed(socket, unsubscribe);
    if (c.opts.mesh && !isPeerSocket) {
      const offAccount = c.opts.mesh.onChange(() => send({ type: "account.updated" }));
      onceClosed(socket, offAccount);
    }
    if (c.opts.terminals) {
      const offTerminals = c.opts.terminals.onChange((pmId) => send({ type: "terminal.changed", pmId }));
      onceClosed(socket, offTerminals);
    }
    if (c.opts.models?.onChange) {
      const offModels = c.opts.models.onChange(() => send({ type: "models.updated" }));
      onceClosed(socket, offModels);
    }
    trackSocket(c, req, socket);
    keepAlive(socket, c.opts.wsHeartbeatMs);

    if (streamRequest.kind === "resync") send({ type: "resync" });
    if (streamRequest.kind === "replay") catchUp(c, socket, req, streamRequest.since, send, unsubscribe);
    const stream = c.ledger.onStream(send, true);
    onceClosed(socket, stream);
    attachClientFrames(c, socket, req, (id) => {
      stream.flushPending();
      send({ type: "replay.ready", id });
    });
  });
}
