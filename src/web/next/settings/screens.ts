import type { UiScreen } from "../../../shared/ui-target.ts";

export const screens = [
  { file: "index.tsx", name: "SettingsWindow" },
  { file: "SettingsNav.tsx", name: "SettingsNav" },
  { file: "ProvidersPage.tsx", name: "ProvidersPage" },
  { file: "ProviderList.tsx", name: "ProviderList" },
  { file: "ProviderAccount.tsx", name: "ProviderAccount" },
  { file: "ProviderSignIn.tsx", name: "ProviderSignIn" },
  { file: "ProviderJob.tsx", name: "ProviderJob" },
  { file: "GeneralPage.tsx", name: "GeneralPage" },
  { file: "ComputersPage.tsx", name: "ComputersPage" },
  { file: "AccountGroup.tsx", name: "AccountGroup" },
  { file: "JoinRow.tsx", name: "JoinRow" },
  { file: "ComputerRow.tsx", name: "ComputerRow" },
  { file: "RenameLine.tsx", name: "RenameLine" },
  { file: "AnswerButton.tsx", name: "AnswerButton" },
] as const satisfies readonly UiScreen[];
