// Invariant: all terminal HTTP and WebSocket endpoints run behind ui-server authentication, Origin validation, session socket tracking, and ledger-backed folder resolution.
import type { FastifyInstance } from "fastify";
import type { UiCtx } from "./context.ts";

/**
 * Precondition: Fastify websocket plugin and entry auth hooks are already registered on the server.
 * Postcondition: registers GET/POST /api/pms/:id/terminals, DELETE /api/terminals/:id, and WebSocket /api/terminals/:id/ws with strict Zod validation, trackSocket session revocation binding, and TerminalManagerError mapping.
 */
export function registerTerminalRoutes(_routes: FastifyInstance, _c: UiCtx): void {
  throw new Error("Not implemented");
}
