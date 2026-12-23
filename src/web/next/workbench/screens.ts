import type { UiScreen } from "../../../shared/ui-target.ts";

export const screens = [
  { file: "index.tsx", name: "Workbench" },
  { file: "MainColumn.tsx", name: "MainColumn" },
  { file: "RightColumn.tsx", name: "RightColumn" },
  { file: "ProfilePage.tsx", name: "ProfilePage" },
] as const satisfies readonly UiScreen[];
