import { useState } from "react";
import type { ShellContent, ShellModel } from "../../../components/WorkPanelShell.tsx";
import { useClient } from "../../../device-scope.tsx";
import { useHubQueryClient } from "../../../query-client.ts";
import { useFetchedQuota } from "../../../quota.ts";
import { quotaUsage } from "../../../selectors.ts";
import { TargetIconButton } from "../../../ui/button.tsx";
import { Popover, PopoverTrigger, TargetPopoverContent } from "../../../ui/popover.tsx";
import { Row } from "../../../ui/row.tsx";
import { Download, Hourglass, Settings, User } from "../../../ui/target-icons.ts";
import { useUpdateReminder } from "../../../update-model.ts";
import type { ListActions } from "./ProjectList.tsx";
import { Usage } from "./Usage.tsx";

export function Footer({ model, shell, actions }: { model: ShellModel; shell: ShellContent; actions: ListActions }) {
  const offer = useUpdateReminder();
  const url = offer?.installer?.downloadUrl ?? offer?.releaseUrl;
  const [open, setOpen] = useState(false);
  const current = model.state.server.currentQuota === true;
  const ready = model.state.phase === "ready";
  // Read ahead, so that the window opens with the last reading in it.
  const { rows, statuses, loading, readFailed, refresh } = useFetchedQuota(useHubQueryClient(), useClient(), {
    current, preload: current && ready, enabled: open && ready && (current || shell.quotaFetchable),
  });
  const legacy = current ? [] : quotaUsage(model.state);
  const blocks = current ? rows : [...legacy, ...rows];
  return (
    <footer className="shrink-0 px-2 pt-2">
      {offer && url && (
        <Row name={`Update to v${offer.latestVersion}`} icon={Download} onClick={() => window.open(url, "_blank", "noopener,noreferrer")} />
      )}
      <div className="nw-footer flex min-w-0 items-center">
        <div className="min-w-0 flex-1">
          {shell.deviceSettings && <Row name="Account" icon={User} onClick={actions.account} />}
        </div>
        <Popover open={open} onOpenChange={setOpen}>
          <PopoverTrigger asChild>
            <TargetIconButton size="large" aria-label="Usage"><Hourglass /></TargetIconButton>
          </PopoverTrigger>
          <TargetPopoverContent className="t-meter-float" aria-label="Usage" side="top">
            <Usage blocks={blocks} statuses={statuses} loading={loading} readFailed={readFailed} onRetry={refresh} />
          </TargetPopoverContent>
        </Popover>
        <TargetIconButton size="large" aria-label="Settings" onClick={actions.settings}><Settings /></TargetIconButton>
      </div>
    </footer>
  );
}
