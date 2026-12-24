import { useEffect, useState } from "react";
import { TargetIconButton } from "../../ui/button.tsx";
import { Loader } from "../../ui/loader.tsx";
import { RefreshCw } from "../../ui/target-icons.ts";

/** Turns only for a press. A page that reads again by itself says so where something is unknown. */
export function SettingsRefresh({ busy, disabled, refresh }: {
  busy: boolean;
  disabled: boolean;
  refresh: () => void;
}) {
  const [isAsked, setAsked] = useState(false);
  useEffect(() => (busy ? () => setAsked(false) : undefined), [busy]);
  return busy && isAsked ? <Loader size="button" /> : (
    <TargetIconButton quiet aria-label="Refresh" disabled={disabled} onClick={() => { setAsked(true); refresh(); }}><RefreshCw /></TargetIconButton>
  );
}
