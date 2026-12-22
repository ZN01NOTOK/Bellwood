import { createServer, type IncomingMessage, type RequestListener } from "node:http";
import type { Socket } from "node:net";
import type { Duplex } from "node:stream";
import { MESH_HTTP_LAN_IDLE_MS, MESH_HTTP_SHORT_IDLE_MS } from "../../shared/limits.ts";
import type { MeshConnection } from "./dialer.ts";
import { park } from "./http-pool.ts";

type Upgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => void;

type RequestParser = {
  constructor: { kOnMessageBegin?: number };
  [key: number]: (() => void) | null;
};

// Node can parse a complete request and part of the next header in a single read.
function onMessageBegin(socket: Socket, begin: () => void): void {
  const parser = (socket as Socket & { parser?: RequestParser }).parser;
  const slot = parser?.constructor.kOnMessageBegin;
  if (parser && slot !== undefined && parser[slot] === null) parser[slot] = begin;
}

export function createMeshHttpServer(route: RequestListener, upgrade: Upgrade) {
  const idle = new Set<Socket>();
  const active = new WeakMap<Socket, number>();
  let closed = false;
  const create = (keepAliveTimeout: number) => {
    const server = createServer({ keepAliveTimeout }, (req, res) => {
      const socket = req.socket;
      // Disable reuse if this runtime cannot signal the start of a message.
      if (!active.has(socket)) res.shouldKeepAlive = false;
      const done = () => {
        const count = active.get(socket);
        if (!count || socket.destroyed) return;
        active.set(socket, count - 1);
        if (count !== 1 || !res.shouldKeepAlive || socket.writableEnded) return;
        if (closed) socket.destroy();
        else park(idle, socket);
      };
      req.once("end", done);
      res.once("finish", done);
      route(req, res);
    });
    server.on("upgrade", (req, socket, head) => {
      idle.delete(req.socket);
      active.delete(req.socket);
      upgrade(req, socket, head);
    });
    return server;
  };
  const lan = create(MESH_HTTP_LAN_IDLE_MS);
  const relay = create(MESH_HTTP_SHORT_IDLE_MS);
  return {
    accept({ socket, link }: MeshConnection) {
      if (closed) {
        socket.destroy();
        return;
      }
      socket.once("close", () => idle.delete(socket));
      (link === "lan" ? lan : relay).emit("connection", socket);
      onMessageBegin(socket, () => {
        idle.delete(socket);
        // Both the upload and response must finish for every pipelined request.
        active.set(socket, (active.get(socket) ?? 0) + 2);
      });
    },
    close() {
      // Injected connections skip Node's listening event and its closeAllConnections registry.
      closed = true;
      for (const socket of idle) socket.destroy();
      idle.clear();
    },
  };
}
