import type { UiScreen } from "../../../shared/ui-target.ts";

export const screens = [
  { file: "SetupPage.tsx", name: "SetupPage" },
  { file: "Roles.tsx", name: "Roles" },
  { file: "Roles.tsx", name: "RoleForm" },
  { file: "RolePage.tsx", name: "RolePage" },
  { file: "RolePage.tsx", name: "Score" },
  { file: "Triggers.tsx", name: "Triggers" },
  { file: "Triggers.tsx", name: "NewTrigger" },
  { file: "Memory.tsx", name: "Memory" },
  { file: "Memory.tsx", name: "MemoryFile" },
  { file: "MemoryEditor.tsx", name: "MemoryEditor" },
  { file: "Environment.tsx", name: "Environment" },
  { file: "index.tsx", name: "ProfilePane" },
  { file: "ProfileHome.tsx", name: "ProfileHome" },
  { file: "ProfileActions.tsx", name: "ProfileActions" },
  { file: "ProfileHistory.tsx", name: "ProfileHistory" },
  { file: "ProfileHistory.tsx", name: "HistoryChange" },
  { file: "ProfileHistory.tsx", name: "HistoryText" },
] as const satisfies readonly UiScreen[];
