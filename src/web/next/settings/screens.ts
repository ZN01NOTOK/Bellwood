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
  { file: "ResourcesPage.tsx", name: "ResourcesPage" },
  { file: "ResourcesPage.tsx", name: "ResourcePanel" },
  { file: "ComputerSelect.tsx", name: "ComputerSelect" },
  { file: "ResourceReview.tsx", name: "ResourceReview" },
  { file: "StorageRows.tsx", name: "StorageRows" },
  { file: "CapabilitiesPage.tsx", name: "CapabilitiesPage" },
  { file: "CapabilityPanel.tsx", name: "CapabilityPanel" },
  { file: "CapabilityRows.tsx", name: "CapabilityRows" },
] as const satisfies readonly UiScreen[];
