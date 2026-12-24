import { TargetIconButton } from "../../ui/button.tsx";
import { Loader } from "../../ui/loader.tsx";
import { RefreshCw } from "../../ui/target-icons.ts";

export function SettingsRefresh({ busy, disabled, refresh }: {
  busy: boolean;
  disabled: boolean;
  refresh: () => void;
}) {
  return busy ? <Loader size="button" /> : (
    <TargetIconButton quiet aria-label="Refresh" disabled={disabled} onClick={refresh}><RefreshCw /></TargetIconButton>
  );
}
