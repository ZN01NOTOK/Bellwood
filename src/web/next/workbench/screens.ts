import type { UiScreen } from "../../../shared/ui-target.ts";

export const screens = [
  { file: "index.tsx", name: "Workbench" },
  { file: "MainColumn.tsx", name: "MainColumn" },
  { file: "RightColumn.tsx", name: "RightColumn" },
  { file: "ProfilePage.tsx", name: "ProfilePage" },
  { file: "work/WorkPage.tsx", name: "WorkPage" },
  { file: "work/WorkHome.tsx", name: "WorkHome" },
  { file: "work/GroupMembers.tsx", name: "GroupMembers" },
  { file: "work/MemberRow.tsx", name: "MemberRow" },
  { file: "work/GroupActivity.tsx", name: "GroupActivity" },
  { file: "work/GroupActivity.tsx", name: "EventRow" },
  { file: "work/WorkerReports.tsx", name: "WorkerReports" },
  { file: "work/ReportOriginal.tsx", name: "ReportOriginal" },
  { file: "work/WorkState.tsx", name: "WorkUnread" },
  { file: "work/WorkState.tsx", name: "MoreFailed" },
] as const satisfies readonly UiScreen[];
