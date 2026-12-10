import type { FastifyInstance } from "fastify";
import type {
  RemoveWorkerRoleResponse,
  WorkerRoleMutationResponse,
  WorkerRoleResponse,
  WorkerRolesListResponse,
} from "../../shared/index.ts";
import type { UiCtx } from "./context.ts";
import { idParam, parseId, parseWithSchema } from "./http.ts";
import {
  optionalRoleReasonBodySchema,
  parseCreateWorkerRoleBody,
  parseUpdateWorkerRoleBody,
} from "./schemas.ts";

type RoleRouteParams = { id?: unknown; roleId?: unknown };

function includeArchivedParam(query: unknown): boolean {
  const raw = (query as { includeArchived?: unknown } | undefined)?.includeArchived;
  return raw === "1" || raw === "true";
}

function optionalReason(body: unknown): string | null {
  if (body === undefined || body === null) return null;
  return parseWithSchema(optionalRoleReasonBodySchema, body).reason ?? null;
}

export function registerRoleRoutes(routes: FastifyInstance, c: UiCtx): void {
  const { ledger } = c;

  routes.get("/api/projects/:id/roles", async (req): Promise<WorkerRolesListResponse> => {
    const projectId = idParam(req.params, "project id");
    const includeArchived = includeArchivedParam(req.query);
    return {
      roles: ledger.listWorkerRoles(projectId, { includeArchived }),
      bareBaseline: ledger.getWorkerRoleBareBaseline(projectId),
    };
  });

  routes.post("/api/projects/:id/roles", async (req, reply) => {
    const projectId = idParam(req.params, "project id");
    const raw = parseCreateWorkerRoleBody(req.body);
    const result = ledger.setWorkerRole({ kind: "user" }, projectId, raw.name, {
      summary: raw.summary,
      text: raw.text ?? "",
      reason: raw.reason ?? null,
      createOnly: true,
    });
    const body: WorkerRoleMutationResponse = {
      role: result.role,
      changed: result.change !== null,
      created: result.created,
    };
    return reply.code(201).send(body);
  });

  routes.get("/api/projects/:id/roles/:roleId", async (req): Promise<WorkerRoleResponse> => {
    const params = req.params as RoleRouteParams;
    const projectId = parseId(params.id, "project id");
    const roleId = parseId(params.roleId, "role id");
    return ledger.getWorkerRoleById(projectId, roleId);
  });

  routes.put("/api/projects/:id/roles/:roleId", async (req): Promise<WorkerRoleMutationResponse> => {
    const params = req.params as RoleRouteParams;
    const projectId = parseId(params.id, "project id");
    const roleId = parseId(params.roleId, "role id");
    const raw = parseUpdateWorkerRoleBody(req.body);
    const result = ledger.updateWorkerRoleById({ kind: "user" }, projectId, roleId, raw);
    return { role: result.role, changed: result.change !== null, created: result.created };
  });

  routes.delete("/api/projects/:id/roles/:roleId", async (req): Promise<RemoveWorkerRoleResponse> => {
    const params = req.params as RoleRouteParams;
    const projectId = parseId(params.id, "project id");
    const roleId = parseId(params.roleId, "role id");
    return ledger.archiveWorkerRoleById({ kind: "user" }, projectId, roleId, optionalReason(req.body));
  });

  routes.post("/api/projects/:id/roles/:roleId/restore", async (req): Promise<WorkerRoleResponse> => {
    const params = req.params as RoleRouteParams;
    const projectId = parseId(params.id, "project id");
    const roleId = parseId(params.roleId, "role id");
    return ledger.restoreWorkerRole({ kind: "user" }, projectId, roleId, optionalReason(req.body));
  });
}
