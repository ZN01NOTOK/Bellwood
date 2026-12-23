import type { UiScreen } from "../../../shared/ui-target.ts";

export const screens = [
  { file: "index.tsx", name: "Workbench" },
  { file: "MainColumn.tsx", name: "MainColumn" },
  { file: "RightColumn.tsx", name: "RightColumn" },
] as const satisfies readonly UiScreen[];
