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

// A status without a mark has no icon to carry its attributes, so its word carries them instead.
export function glyphlessStatusData(status: WorkStatus, workerId?: WorkerId | null, source?: WorkStatusSource) {
  return WORK_STATUS_GLYPHS[status].shape === null ? workStatusData(status, workerId, source) : {};
}

export function WorkStatusIcon({
  status,
  textOnly = false,
  workerId,
  statusSource,
  className,
}: {
  status: WorkStatus | null;
  textOnly?: boolean;
  workerId?: WorkerId | null | undefined;
  statusSource?: WorkStatusSource | undefined;
  className?: string;
}): React.ReactElement | null {
  const mobile = useMobileShell();
  if (status === null || WORK_STATUS_GLYPHS[status].shape === null) return null;
  const props = {
    "aria-hidden": true,
    ...workStatusData(status, workerId, statusSource),
    className: cn("work-status-icon", className),
  } as const;
  if (!mobile && textOnly) return <span {...props} />;
  return <WorkStatusGlyph status={status} {...props} />;
}
