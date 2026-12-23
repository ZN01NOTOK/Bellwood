import type { UiScreen } from "../../../shared/ui-target.ts";

export const screens = [
  { file: "index.tsx", name: "Workbench" },
  { file: "MainColumn.tsx", name: "MainColumn" },
  { file: "RightColumn.tsx", name: "RightColumn" },
  { file: "ProfilePage.tsx", name: "ProfilePage" },
  { file: "files/FilesPage.tsx", name: "FilesPage" },
  { file: "files/FileRows.tsx", name: "FileRows" },
  { file: "files/ReaderPage.tsx", name: "ReaderPage" },
  { file: "files/OpenFile.tsx", name: "OpenFile" },
  { file: "files/FileView.tsx", name: "FileView" },
] as const satisfies readonly UiScreen[];
