import type { AgentSessionRow } from "../../shared/domain.ts";
import type { WorkerRoleId } from "../../shared/memory.ts";
import { ensureMemoryDir } from "../memory/store.ts";

export interface RoleMemoryAddDirsOptions {
  readonly roleMemoryDir?: string;
  readonly roleIds?: readonly WorkerRoleId[];
}

export function withMemoryAddDirs(
  row: AgentSessionRow,
  pmMemoryDir: string | undefined,
  options?: RoleMemoryAddDirsOptions,
): AgentSessionRow {
  if (!pmMemoryDir || row.role !== "pm" || row.pmId === null) return row;
  const roots = {
    pmMemoryDir,
    ...(options?.roleMemoryDir === undefined ? {} : { roleMemoryDir: options.roleMemoryDir }),
  };
  const dirs = [ensureMemoryDir(roots, { kind: "pm", pmId: row.pmId })];
  if (options?.roleIds !== undefined && options.roleIds.length > 0) {
    const sortedUnique = [...new Set(options.roleIds)].sort((a, b) => a - b);
    for (const roleId of sortedUnique) {
      dirs.push(ensureMemoryDir(roots, { kind: "role", roleId }));
    }
  }
  const missing = dirs.filter((dir) => !row.addDirs.includes(dir));
  if (missing.length === 0) return row;
  return { ...row, addDirs: [...row.addDirs, ...missing] };
}
