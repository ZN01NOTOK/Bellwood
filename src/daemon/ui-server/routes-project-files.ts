// Invariant: project file HTTP routes enforce cookie or mesh authentication, map ProjectFilesError without leaking host paths, and restrict desktop actions to local same-machine callers.
import type { FastifyInstance } from "fastify";
import type { ProjectFilesService } from "../project-files.ts";
import type { UiCtx } from "./context.ts";

/**
 * Precondition: app is an authenticated UI Fastify plugin instance and c holds serverInfo and runOpen.
 * Postcondition: registers GET /api/pms/:pmId/files/list, /search, /content, and POST /api/pms/:pmId/files/action/:action.
 */
export function registerProjectFileRoutes(_app: FastifyInstance, _c: UiCtx, _service?: ProjectFilesService): void {
  throw new Error("Not implemented");
}
