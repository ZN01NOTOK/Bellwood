import type * as React from "react";
import type { WorkerId } from "../../shared/index.ts";
import { cn } from "../lib/utils.ts";
import { useMobileShell } from "../shell-layout.ts";
import { WORK_STATUS_GLYPHS, WorkStatusGlyph } from "../ui/status-glyphs.tsx";
import type { WorkStatus } from "../work-status.ts";

export type WorkStatusSource = "header" | "card" | "user-action" | "row" | "completed-row" | "popover" | "role-row";

export function workStatusData(status: WorkStatus, workerId?: WorkerId | null, source?: WorkStatusSource) {
  return {
    "data-status": status,
    "data-work-status": status,
    "data-worker-id": workerId != null ? String(workerId) : undefined,
    "data-worker-status-source": workerId != null ? source : undefined,
  };
}

export function WorkStatusIcon({
  status,
  textOnly = false,
  workerId,
  statusSource,
  className,
}: {
  status: WorkStatus;
  textOnly?: boolean;
  workerId?: WorkerId | null | undefined;
  statusSource?: WorkStatusSource | undefined;
  className?: string;
}): React.ReactElement {
  const mobile = useMobileShell();
  const props = {
    "aria-hidden": true,
    ...workStatusData(status, workerId, statusSource),
    className: cn("work-status-icon", className),
  } as const;
  if (WORK_STATUS_GLYPHS[status].shape === null || (!mobile && textOnly)) return <span {...props} />;
  return <WorkStatusGlyph status={status} {...props} />;
}
