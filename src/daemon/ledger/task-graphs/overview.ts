import type { AgentSessionRow, TaskGraph, TaskGraphId } from "../../../shared/domain.ts";
import { isAgentVendor, type AgentVendor } from "../../../shared/vendors.ts";
import { hydrateGraphs } from "./store.ts";
import type { TaskGraphCtx, TaskGraphDbRow } from "./types.ts";

export function activeSnapshotGraphs(g: TaskGraphCtx): TaskGraph[] {
  const rows = g.db.all<TaskGraphDbRow>(
    `SELECT g.* FROM task_graphs g
       JOIN projects p ON p.id = g.project_id
      WHERE g.status = 'active' AND p.status = 'active'
      ORDER BY g.updated_at DESC, g.id DESC`,
  );
  return hydrateGraphs(g, rows);
}

export function graphNeedsCapabilityInventory(
  g: TaskGraphCtx,
  caller: AgentSessionRow | null,
  graphId?: TaskGraphId,
): boolean {
  if (caller === null || caller.role !== "pm" || caller.pmId === null) return false;
  const row =
    graphId !== undefined
      ? g.db.get<{ x: number }>(
          `SELECT 1 AS x FROM task_graph_steps n
             JOIN task_graph_step_sandbox s ON s.step_id = n.id
            WHERE n.graph_id = ? AND n.status != 'done' AND s.no_outer_sandbox = 1
            LIMIT 1`,
          graphId,
        )
      : g.db.get<{ x: number }>(
          `SELECT 1 AS x FROM task_graph_steps n
             JOIN task_graphs g ON g.id = n.graph_id
             JOIN task_graph_step_sandbox s ON s.step_id = n.id
            WHERE g.pm_id = ? AND g.status = 'active' AND n.status != 'done' AND s.no_outer_sandbox = 1
            LIMIT 1`,
          caller.pmId,
        );
  return row !== undefined;
}

export function graphAutoDispatchVendors(g: TaskGraphCtx, caller: AgentSessionRow | null, graphId?: TaskGraphId): AgentVendor[] {
  if (caller === null || caller.role !== "pm" || caller.pmId === null) return [];
  const rows =
    graphId !== undefined
      ? g.db.all<{ vendor: string }>(
          "SELECT vendor FROM task_graph_steps WHERE graph_id = ? AND status != 'done' AND vendor IS NOT NULL",
          graphId,
        )
      : g.db.all<{ vendor: string }>(
          `SELECT n.vendor FROM task_graph_steps n
             JOIN task_graphs g ON g.id = n.graph_id
            WHERE g.pm_id = ? AND g.status = 'active' AND n.status != 'done' AND n.vendor IS NOT NULL`,
          caller.pmId,
        );
  return [...new Set(rows.map((r) => r.vendor).filter(isAgentVendor))];
}
