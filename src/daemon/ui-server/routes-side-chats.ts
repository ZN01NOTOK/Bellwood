// Invariant: side-chat HTTP endpoints validate request bodies against shared limits and delegate atomically to the ledger.
import type { FastifyInstance } from "fastify";
import type { UiCtx } from "./context.ts";

/**
 * Precondition: routes is the authenticated UI Fastify scope and c holds the live ledger and uploads config.
 * Postcondition: registers POST /api/pms/:id/side-chats, POST /api/conversations/:id/side-chat/draft-summary,
 * POST /api/conversations/:id/return-to-pm, and PATCH /api/conversations/:id/title.
 */
export function registerSideChatRoutes(routes: FastifyInstance, c: UiCtx): void {
  void routes;
  void c;
  throw new Error("Not implemented");
}
