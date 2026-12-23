import { useState } from "react";
import type { ShellContent, ShellModel } from "../../../components/WorkPanelShell.tsx";
import { useClient } from "../../../device-scope.tsx";
import { formatQuotaReset } from "../../../format.ts";
import { useHubQueryClient } from "../../../query-client.ts";
import { useFetchedQuota } from "../../../quota.ts";
import { quotaMeterOf } from "../../../rail-model.ts";
import { quotaUsage } from "../../../selectors.ts";
import { TargetIconButton } from "../../../ui/button.tsx";
import { Loader } from "../../../ui/loader.tsx";
import { Popover, PopoverTrigger, TargetPopoverContent } from "../../../ui/popover.tsx";
import { GroupTitle, Row } from "../../../ui/row.tsx";
import { Download, Hourglass, Settings, User } from "../../../ui/target-icons.ts";
import { useUpdateReminder } from "../../../update-model.ts";
import type { ListActions } from "./ProjectList.tsx";

export function Footer({ model, shell, actions }: { model: ShellModel; shell: ShellContent; actions: ListActions }) {
  const offer = useUpdateReminder();
  const url = offer?.installer?.downloadUrl ?? offer?.releaseUrl;
  const [open, setOpen] = useState(false);
  const current = model.state.server.currentQuota === true;
  const ready = model.state.phase === "ready";
  const { rows, statuses, loading } = useFetchedQuota(useHubQueryClient(), useClient(), {
    current, preload: current && ready, enabled: open && ready && (current || shell.quotaFetchable),
  });
  const legacy = current ? [] : quotaUsage(model.state);
  const meter = quotaMeterOf(current ? rows : legacy);
  const blocks = current ? rows : [...legacy, ...rows];
  return (
    <footer className="shrink-0 px-2">
      {offer && url && (
        <Row name={`Update to v${offer.latestVersion}`} icon={Download} onClick={() => window.open(url, "_blank", "noopener,noreferrer")} />
      )}
      <div className="flex min-w-0 items-center gap-1">
        <div className="min-w-0 flex-1">
          {shell.deviceSettings && <Row name="Account" icon={User} onClick={actions.account} />}
        </div>
        <div className="shrink-0">
          <Popover open={open} onOpenChange={setOpen}>
            <PopoverTrigger asChild>
              {meter ? (
                <Row icon={Hourglass} name={`${meter.percent}%`} aria-label={`Usage ${meter.percent}%`} />
              ) : <TargetIconButton aria-label="Usage"><Hourglass /></TargetIconButton>}
            </PopoverTrigger>
            <TargetPopoverContent aria-label="Usage" side="top">
              <div className="nw-usage p-2">
                {blocks.map((block, i) => {
                  const name = block.group ? `${block.name} ${block.group}` : block.name;
                  return (
                    <section key={block.id} aria-label={name}>
                      <GroupTitle flush={i === 0} name={name} />
                      <ul>
                        {block.windows.map(win => (
                          <li key={win.key} title={win.short}>
                            <Row name={win.resetsAt === null ? win.short : `Until ${formatQuotaReset(win.resetsAt)}`} end={`${win.percent}%`} />
                          </li>
                        ))}
                      </ul>
                    </section>
                  );
                })}
                {loading && <div className="px-3 py-2"><Loader /></div>}
                {statuses.map(status => status.phase === "failed" && <Row key={status.name} name={`Couldn’t update ${status.name}`} />)}
                {!loading && !blocks.length && !statuses.length && <Row icon={Hourglass} name="No usage available" />}
              </div>
            </TargetPopoverContent>
          </Popover>
        </div>
        <TargetIconButton aria-label="Settings" onClick={actions.settings}><Settings /></TargetIconButton>
      </div>
    </footer>
  );
}
