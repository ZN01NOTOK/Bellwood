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
} from "../../shared/limits.ts";
import type { MeshConnection } from "./dialer.ts";

export function park(idle: Set<Socket>, socket: Socket): void {
  idle.add(socket);
  for (const oldest of idle) {
    if (idle.size <= MESH_HTTP_IDLE_TOTAL) break;
    idle.delete(oldest);
    oldest.destroy();
  }
}

interface SocketState {
  invalidate: () => void;
  lan: boolean;
  hinted: boolean;
}

export class MeshAgent extends Agent {
  readonly fresh = new Agent({ keepAlive: false });
  readonly #dial: (done: (error: Error | null, connection: MeshConnection) => void) => void;
  readonly #idle: Set<Socket>;
  readonly #state = new WeakMap<Socket, SocketState>();
  readonly #lifetime = new AbortController();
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

  #generation(): () => void {
    const invalidate = () => {
      if (this.#invalidate !== invalidate) return;
      this.#invalidate = this.#generation();
      for (const socket of this.#idle) {
        if (!this.#state.has(socket)) continue;
        this.#idle.delete(socket);
        socket.destroy();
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
      this.#state.set(socket, { invalidate, lan: link === "lan", hinted: false });
      socket.once("close", () => this.#idle.delete(socket));
      // Upgrades leave Node's Agent, but must still close when trust is revoked.
      socket.once("agentRemove", () => {
        const retire = () => socket.destroy();
        signal.addEventListener("abort", retire, { once: true });
        socket.once("close", () => signal.removeEventListener("abort", retire));
      });
      callback?.(null, socket);
    });
  }

  recordHint(socket: Socket, hint: string | string[] | undefined): void {
    const state = this.#state.get(socket);
    if (state) state.hinted = typeof hint === "string" && /^timeout=\d+(?:\s*,|$)/.test(hint);
  }

  override keepSocketAlive(socket: Socket): boolean {
    const state = this.#state.get(socket);
    if (this.#lifetime.signal.aborted || !state || state.invalidate !== this.#invalidate) return false;
    // Node applies the peer's timeout buffer here, but the type declaration omits its boolean result.
    if ((super.keepSocketAlive(socket) as unknown) === false) return false;
    if (!state.lan || !state.hinted) {
      socket.setTimeout(Math.min(socket.timeout ?? Infinity, MESH_HTTP_SHORT_IDLE_MS - MESH_HTTP_IDLE_BUFFER_MS));
    }
    // A direct dial can win while relay requests to the same peer are still in flight.
    const mine = [...this.#idle].filter((other) => this.#state.has(other));
    const relayed = state.lan ? [] : mine.filter((other) => !this.#state.get(other)?.lan);
    const oldest = relayed.length >= MESH_HTTP_IDLE_RELAY_PER_PEER ? relayed[0] : mine.length >= MESH_HTTP_IDLE_PER_PEER ? mine[0] : undefined;
    if (oldest) {
      this.#idle.delete(oldest);
      oldest.destroy();
    }
    park(this.#idle, socket);
    return true;
  }

  override reuseSocket(socket: Socket, req: ClientRequest): void {
    this.#idle.delete(socket);
    const state = this.#state.get(socket);
    if (state) state.hinted = false;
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
