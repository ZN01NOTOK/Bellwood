import type { UiScreen } from "../../../shared/ui-target.ts";

export const screens = [
  { file: "index.tsx", name: "SettingsWindow" },
  { file: "SettingsNav.tsx", name: "SettingsNav" },
  { file: "GeneralPage.tsx", name: "GeneralPage" },
] as const satisfies readonly UiScreen[];
