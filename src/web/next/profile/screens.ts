import type { UiScreen } from "../../../shared/ui-target.ts";

export const screens = [
  { file: "index.tsx", name: "ProfilePane" },
  { file: "ProfileHome.tsx", name: "ProfileHome" },
  { file: "ProfileActions.tsx", name: "ProfileActions" },
  { file: "ProfileHistory.tsx", name: "ProfileHistory" },
  { file: "ProfileHistory.tsx", name: "HistoryChange" },
  { file: "ProfileHistory.tsx", name: "HistoryText" },
] as const satisfies readonly UiScreen[];
