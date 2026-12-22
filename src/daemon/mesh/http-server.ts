import { createServer, type IncomingMessage, type RequestListener } from "node:http";
import type { Socket } from "node:net";
import type { Duplex } from "node:stream";
import { MESH_HTTP_LAN_IDLE_MS, MESH_HTTP_SHORT_IDLE_MS } from "../../shared/limits.ts";
import type { MeshConnection } from "./dialer.ts";
import { park } from "./http-pool.ts";

type Upgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => void;

export function createMeshHttpServer(route: RequestListener, upgrade: Upgrade) {
  const idle = new Set<Socket>();
  const active = new WeakMap<Socket, number>();
  let closed = false;
  const create = (keepAliveTimeout: number) => {
    const server = createServer({ keepAliveTimeout }, (req, res) => {
      const socket = req.socket;
      idle.delete(socket);
      // A pipelined request or unfinished upload can still own this connection after a response finishes.
      active.set(socket, (active.get(socket) ?? 0) + 2);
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
    },
    close() {
      // Injected connections skip Node's listening event and its closeAllConnections registry.
      closed = true;
      for (const socket of idle) socket.destroy();
      idle.clear();
    },
  };
}
