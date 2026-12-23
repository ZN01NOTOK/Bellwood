import type { ReactNode } from "react";
import { useDesktopSwitch } from "../desktop-switch.ts";
import { TargetButton } from "../ui/button.tsx";
import { Toast, ToastPlace } from "../ui/toast.tsx";

/** The way back stays on every page of the progress build, whatever is finished below it. */
export function Frame({ onSettings, children }: { onSettings?: (() => void) | undefined; children: ReactNode }) {
  const { problem, switchTo, dismiss } = useDesktopSwitch();
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <nav aria-label="New desktop" className="flex shrink-0 flex-wrap items-center gap-2 px-4 py-2">
        <TargetButton onClick={() => switchTo("legacy")}>Back to current desktop</TargetButton>
        {onSettings && <TargetButton onClick={onSettings}>Settings</TargetButton>}
      </nav>
      <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
        {children}
        {problem !== null && (
          <ToastPlace>
            <Toast id={problem} kind="error" onDismiss={dismiss}>{problem}</Toast>
          </ToastPlace>
        )}
      </div>
    </div>
  );
}
