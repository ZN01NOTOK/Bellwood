import type { PmId } from "./domain.ts";
import type { ProjectCard } from "./hub.ts";
import type { LaunchContext } from "./ledger.ts";
import { DEFAULT_AGENT_VENDOR, type AgentVendor } from "./vendors.ts";
import type { RoleCatalogLine } from "./worker-roles.ts";

// Invariant: a seat is what the system prompt reads. Kind decides the shared sections; workspace and memory are per-seat attributes, never part of the identity.

export const AGENT_SEAT_KINDS = ["pm", "side_chat", "worker", "worker_readonly"] as const;
export type AgentSeatKind = (typeof AGENT_SEAT_KINDS)[number];

export interface SeatPm {
  readonly id: PmId;
  readonly name: string;
}

export interface SeatWorkspace {
  readonly name: string;
  readonly description: string | null;
  readonly mainFolder: string;
  readonly otherFolders: readonly string[];
}

export interface SeatMemory {
  readonly dir: string;
  readonly resident: string;
}

export interface SeatRole {
  readonly name: string;
  readonly revision: number;
  readonly resident: string;
}

export type AgentSeat =
  | {
      readonly kind: "pm";
      readonly pm: SeatPm;
      readonly workspace: SeatWorkspace | null;
      readonly memory: SeatMemory;
      readonly roles?: readonly RoleCatalogLine[];
    }
  | { readonly kind: "side_chat"; readonly pm: SeatPm; readonly workspace: SeatWorkspace | null; readonly memory: SeatMemory }
  | { readonly kind: "worker"; readonly naturalReport?: boolean; readonly pm: SeatPm; readonly workspace: SeatWorkspace | null; readonly role?: SeatRole | null }
  | { readonly kind: "worker_readonly"; readonly naturalReport?: boolean; readonly pm: SeatPm; readonly workspace: SeatWorkspace | null; readonly role?: SeatRole | null };

export function seatWorkspaceOf(project: ProjectCard | null): SeatWorkspace | null {
  if (project === null) return null;
  return { name: project.name, description: project.description, mainFolder: project.mainFolder, otherFolders: project.otherFolders };
}

/** `memoryDir` is the directory this seat reads memory files from: the PM's own directory, or the side chat's launch copy. */
export function agentSeatOf(
  ctx: Pick<LaunchContext, "role" | "pm" | "project" | "worker" | "roles" | "naturalReport">,
  memoryDir: string,
  role: SeatRole | null = null,
): AgentSeat {
  const pm = { id: ctx.pm.id, name: ctx.pm.name };
  const workspace = seatWorkspaceOf(ctx.project);
  const memory = { dir: memoryDir, resident: ctx.pm.persona };
  if (ctx.role === "pm") return { kind: "pm", pm, workspace, memory, roles: ctx.roles ?? [] };
  if (ctx.worker?.kind === "side_chat") return { kind: "side_chat", pm, workspace, memory };
  return { kind: ctx.worker?.readonly ? "worker_readonly" : "worker", pm, workspace, role, naturalReport: ctx.naturalReport };
}

export function launchVendorOf(ctx: Pick<LaunchContext, "role" | "pm" | "vendor">): AgentVendor {
  return (ctx.role === "pm" ? ctx.pm.vendor : ctx.vendor) ?? DEFAULT_AGENT_VENDOR;
}
