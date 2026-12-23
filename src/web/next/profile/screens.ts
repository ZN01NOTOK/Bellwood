import type { UiScreen } from "../../../shared/ui-target.ts";

export const screens = [
  { file: "index.tsx", name: "ProfilePane" },
  { file: "ProfileHome.tsx", name: "ProfileHome" },
  { file: "ProfileActions.tsx", name: "ProfileActions" },
] as const satisfies readonly UiScreen[];
