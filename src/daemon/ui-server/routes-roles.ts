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

function legacyRoleRequest(query: unknown): boolean {
  return (query as { v?: string } | undefined)?.v === undefined;
}

// Older mobile lists hide usage only for numeric zero, but details print the counts verbatim.
const hiddenUsage = { uses14d: 0 };
const noSamples = { count: 0, total: 0 };

function roleDetail(query: unknown, role: WorkerRoleResponse) {
  if (!legacyRoleRequest(query)) return role;
  return {
    ...role,
    bareBaseline: hiddenUsage,
    scorecard: {
      uses7d: "—", uses14d: "—", lastUsedAt: null,
      settled14d: 0, firstPass14d: 0,
      deliveredReviewFail: noSamples, asReviewerFail: noSamples,
      rework: noSamples, timeout: noSamples, problem: noSamples,
      revisionCount: role.revision - 1, byRevision: [], revisionComparison: null,
    },
  };
}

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
    const roles = ledger.listWorkerRoles(projectId, { includeArchived });
    return { roles: legacyRoleRequest(req.query) ? roles.map(role => ({ ...role, scorecard: hiddenUsage })) : roles };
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
      role: roleDetail(req.query, result.role),
      changed: result.change !== null,
      created: result.created,
    };
    return reply.code(201).send(body);
  });

  routes.get("/api/projects/:id/roles/:roleId", async (req): Promise<WorkerRoleResponse> => {
    const params = req.params as RoleRouteParams;
    const projectId = parseId(params.id, "project id");
    const roleId = parseId(params.roleId, "role id");
    return roleDetail(req.query, ledger.getWorkerRoleById(projectId, roleId));
  });

  routes.put("/api/projects/:id/roles/:roleId", async (req): Promise<WorkerRoleMutationResponse> => {
    const params = req.params as RoleRouteParams;
    const projectId = parseId(params.id, "project id");
    const roleId = parseId(params.roleId, "role id");
    const raw = parseUpdateWorkerRoleBody(req.body);
    const result = ledger.updateWorkerRoleById({ kind: "user" }, projectId, roleId, raw);
    return { role: roleDetail(req.query, result.role), changed: result.change !== null, created: result.created };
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
    const role = ledger.restoreWorkerRole({ kind: "user" }, projectId, roleId, optionalReason(req.body));
    return roleDetail(req.query, role);
  });
}
