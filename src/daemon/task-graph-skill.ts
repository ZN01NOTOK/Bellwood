import { rmSync } from "node:fs";
import { join } from "node:path";
import { HUB_COMMAND } from "../shared/names.ts";
import { TASK_GRAPH_MANUAL_SUMMARY } from "../shared/task-graph-skill.ts";

export function taskGraphManualNote(): string {
  return `任务图手册（${TASK_GRAPH_MANUAL_SUMMARY}）：运行 \`${HUB_COMMAND} help graph\``;
}

export function removeProductSkills(sessionDir: string): void {
  rmSync(join(sessionDir, "skills"), { recursive: true, force: true });
}
