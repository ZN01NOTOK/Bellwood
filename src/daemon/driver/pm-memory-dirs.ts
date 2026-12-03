import type { AgentSessionRow } from "../../shared/domain.ts";
import { ensureMemoryDir } from "../memory/store.ts";

export function withMemoryAddDirs(row: AgentSessionRow, pmMemoryDir: string | undefined): AgentSessionRow {
  if (!pmMemoryDir || row.role !== "pm" || row.pmId === null) return row;
  const dir = ensureMemoryDir({ pmMemoryDir }, { kind: "pm", pmId: row.pmId });
  if (row.addDirs.includes(dir)) return row;
  return { ...row, addDirs: [...row.addDirs, dir] };
}
