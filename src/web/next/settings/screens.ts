import type { UiScreen } from "../../../shared/ui-target.ts";

export const screens = [
  { file: "index.tsx", name: "SettingsWindow" },
  { file: "SettingsNav.tsx", name: "SettingsNav" },
  { file: "GeneralPage.tsx", name: "GeneralPage" },
  { file: "ComputersPage.tsx", name: "ComputersPage" },
  { file: "AccountGroup.tsx", name: "AccountGroup" },
  { file: "JoinRow.tsx", name: "JoinRow" },
  { file: "ComputerRow.tsx", name: "ComputerRow" },
  { file: "RenameLine.tsx", name: "RenameLine" },
  { file: "AnswerButton.tsx", name: "AnswerButton" },
  { file: "SecurityPage.tsx", name: "SecurityPage" },
] as const satisfies readonly UiScreen[];
