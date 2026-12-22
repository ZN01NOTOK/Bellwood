import { Agent, type ClientRequest } from "node:http";
import type { Socket } from "node:net";
import { callbackify } from "node:util";
import {
  MESH_HTTP_IDLE_BUFFER_MS,
  MESH_HTTP_IDLE_PER_PEER,
  MESH_HTTP_IDLE_RELAY_PER_PEER,
  MESH_HTTP_IDLE_TOTAL,
  MESH_HTTP_LAN_IDLE_MS,
  MESH_HTTP_SHORT_IDLE_MS,
  MESH_HTTP_SNAPSHOT_WAITERS,
} from "../../shared/limits.ts";
import type { MeshConnection } from "./dialer.ts";

function destroyIdle(idle: Set<Socket>, socket: Socket): void {
  idle.delete(socket);
  socket.destroy();
}

function discard(idle: Set<Socket>, socket: Socket): void {
  destroyIdle(idle, socket);
  // Node's LIFO checkout can reach a destroyed socket before its asynchronous close.
  socket.emit("agentRemove");
}

export function park(idle: Set<Socket>, socket: Socket, evict = destroyIdle): void {
  idle.add(socket);
  for (const oldest of idle) {
    if (idle.size <= MESH_HTTP_IDLE_TOTAL) break;
    evict(idle, oldest);
  }
}

function peerIdleMs(hint: string | string[] | undefined): number {
  if (hint === undefined) return MESH_HTTP_SHORT_IDLE_MS - MESH_HTTP_IDLE_BUFFER_MS;
  let timeout = Infinity;
  for (const parameter of (Array.isArray(hint) ? hint.join(",") : hint).split(",")) {
    if (!/^\s*timeout\b/i.test(parameter)) continue;
    const match = /^\s*timeout\s*=\s*(\d+)\s*$/i.exec(parameter);
    if (!match) return 0;
    timeout = Math.min(timeout, Number(match[1]) * 1000);
  }
  return (Number.isFinite(timeout) ? timeout : MESH_HTTP_SHORT_IDLE_MS) - MESH_HTTP_IDLE_BUFFER_MS;
}

interface SocketState {
  invalidate: () => void;
  lan: boolean;
  idleMs: number;
}

export class MeshAgent extends Agent {
  readonly fresh = new Agent({ keepAlive: false });
  readonly #dial: (done: (error: Error | null, connection: MeshConnection) => void) => void;
  readonly #idle: Set<Socket>;
  readonly #state = new WeakMap<Socket, SocketState>();
  readonly #lifetime = new AbortController();
  readonly #waiting = new Set<() => void>();
  #syncing = false;
  #invalidate = this.#generation();

  constructor(dial: () => Promise<MeshConnection>, allIdle: Set<Socket>) {
    super({
      keepAlive: true,
      timeout: MESH_HTTP_LAN_IDLE_MS - MESH_HTTP_IDLE_BUFFER_MS,
      agentKeepAliveTimeoutBuffer: MESH_HTTP_IDLE_BUFFER_MS,
    });
    this.#dial = callbackify(dial);
    this.#idle = allIdle;
    this.fresh.createConnection = this.createConnection.bind(this);
  }

  get invalidateIdle(): () => void {
    return this.#invalidate;
  }

  // Concurrent syncs would repeatedly dial and discard all but one relay channel.
  async syncSnapshot(signal: AbortSignal, send: () => Promise<Response>): Promise<Response> {
    if (this.#syncing) {
      if (this.#waiting.size >= MESH_HTTP_SNAPSHOT_WAITERS) return send();
      const waiting = AbortSignal.any([signal, this.#lifetime.signal]);
      waiting.throwIfAborted();
      await new Promise<void>((resolve, reject) => {
        const resume = () => {
          waiting.removeEventListener("abort", cancel);
          this.#waiting.delete(resume);
          resolve();
        };
        const cancel = () => {
          this.#waiting.delete(resume);
          reject(waiting.reason);
        };
        this.#waiting.add(resume);
        waiting.addEventListener("abort", cancel, { once: true });
      });
    }
    this.#syncing = true;
    try {
      return await send();
    } finally {
      const next = this.#waiting.values().next().value;
      if (next) next();
      else this.#syncing = false;
    }
  }

  pruneIdle(): void {
    for (const socket of this.#idle) {
      if (socket.destroyed || !socket.writable || !socket.readable) discard(this.#idle, socket);
    }
  }

  #generation(): () => void {
    const invalidate = () => {
      if (this.#invalidate !== invalidate) return;
      this.#invalidate = this.#generation();
      for (const socket of this.#idle) {
        if (!this.#state.has(socket)) continue;
        discard(this.#idle, socket);
      }
    };
    return invalidate;
  }

  override createConnection(_options: unknown, callback?: (error: Error | null, socket: Socket) => void): undefined {
    const invalidate = this.#invalidate;
    const fail = (error: Error) => callback?.(error, undefined as unknown as Socket);
    const { signal } = this.#lifetime;
    if (signal.aborted) {
      process.nextTick(fail, new Error("Mesh agent closed"));
      return;
    }
    this.#dial((error, connection) => {
      if (error) return fail(error);
      const { socket, link } = connection;
      if (signal.aborted) {
        socket.destroy();
        fail(new Error("Mesh agent closed"));
        return;
      }
      this.#state.set(socket, { invalidate, lan: link === "lan", idleMs: peerIdleMs(undefined) });
      socket.once("close", () => this.#idle.delete(socket));
      // Upgrades leave Node's Agent, but must still close when trust is revoked.
      socket.once("agentRemove", () => {
        this.#idle.delete(socket);
        if (socket.destroyed) return;
        const retire = () => socket.destroy();
        signal.addEventListener("abort", retire, { once: true });
        socket.once("close", () => signal.removeEventListener("abort", retire));
      });
      callback?.(null, socket);
    });
  }

  recordHint(socket: Socket, hint: string | string[] | undefined): void {
    const state = this.#state.get(socket);
    if (state) state.idleMs = peerIdleMs(hint);
  }

  override keepSocketAlive(socket: Socket): boolean {
    const state = this.#state.get(socket);
    if (!socket.readable || this.#lifetime.signal.aborted || !state || state.invalidate !== this.#invalidate || state.idleMs <= 0) return false;
    // Node applies the peer's timeout buffer here, but the type declaration omits its boolean result.
    if ((super.keepSocketAlive(socket) as unknown) === false) return false;
    const cap = (state.lan ? MESH_HTTP_LAN_IDLE_MS : MESH_HTTP_SHORT_IDLE_MS) - MESH_HTTP_IDLE_BUFFER_MS;
    socket.setTimeout(Math.min(socket.timeout ?? Infinity, state.idleMs, cap));
    this.pruneIdle();
    // A direct dial can win while relay requests to the same peer are still in flight.
    const mine = [...this.#idle].filter((other) => this.#state.has(other));
    const relayed = state.lan ? [] : mine.filter((other) => !this.#state.get(other)?.lan);
    const oldest = relayed.length >= MESH_HTTP_IDLE_RELAY_PER_PEER ? relayed[0] : mine.length >= MESH_HTTP_IDLE_PER_PEER ? mine[0] : undefined;
    if (oldest) discard(this.#idle, oldest);
    park(this.#idle, socket, discard);
    return true;
  }

  override reuseSocket(socket: Socket, req: ClientRequest): void {
    this.#idle.delete(socket);
    const state = this.#state.get(socket);
    if (state) state.idleMs = peerIdleMs(undefined);
    socket.setTimeout(0);
    super.reuseSocket(socket, req);
  }

  override destroy(): void {
    this.#lifetime.abort();
    this.#invalidate();
    this.fresh.destroy();
    super.destroy();
  }
}
