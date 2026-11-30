import type { FastifyInstance } from "fastify";
import type { ProjectFilesService } from "../project-files.ts";
import type { UiCtx } from "./context.ts";

// Invariant: project file HTTP routes enforce cookie or Mesh mTLS auth via UiCtx entry hooks, apply sandbox CSP and nosniff on content responses, and restrict desktop actions to loopback callers.

/**
 * Precondition: routes is a Fastify plugin registered inside createUiServer after entry auth hooks; service enforces bound-folder and dataHome isolation.
 * Postcondition: registers GET /api/pms/:id/files/list, GET /api/pms/:id/files/search, GET /api/pms/:id/files/content (with RFC 9110 Range and sandbox CSP), and POST /api/pms/:id/files/action (loopback only).
 */
export function registerProjectFileRoutes(_routes: FastifyInstance, _c: UiCtx, _service: ProjectFilesService): void {
  throw new Error("Not implemented");
}
