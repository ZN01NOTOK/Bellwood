import type * as React from "react";
import { useMemo, useState } from "react";
import { useClient } from "../device-scope.tsx";
import { cn } from "../lib/utils.ts";
import { useHubQueryClient } from "../query-client.ts";
import { useFetchedQuota } from "../quota.ts";
import { quotaMeterOf, type QuotaMeter } from "../rail-model.ts";
import { useResourcesAttention } from "../resources-model.ts";
import type { QuotaVendor } from "../selectors.ts";
import { useServerInfo } from "../server-info.tsx";
import { Download, Hourglass, Settings, User } from "../ui/icons.ts";
import { useUpdateReminder } from "../update-model.ts";
import { useClippedTitle } from "../use-clipped-title.ts";
import { QuotaHourglass } from "./QuotaHourglass.tsx";
import { QuotaPopover } from "./QuotaPopover.tsx";

interface FooterProps {
  meter: QuotaMeter | null;
  quota: readonly QuotaVendor[];
  quotaFetchable: boolean;
  quotaReady: boolean;
  onOpenSettings: () => void;
  onOpenUpdates: () => void;
  onOpenAccount: () => void;
  settingsOpen: boolean;
}
const ITEM = "grid size-8 shrink-0 place-items-center rounded-full hover:bg-list-hover data-[state=open]:bg-list-selected";
const TILE = "grid place-items-center";
function UsageTrigger({ meter, ...rest }: { meter: QuotaMeter | null } & React.ComponentProps<"button">) {
  if (meter === null) {
    return (
      <button type="button" aria-label="Usage" title="Usage" className={cn(ITEM, "hourglass-trigger touch-target text-rail-ink")} {...rest}>
        <span className={TILE}>
          <Hourglass className="size-4" aria-hidden="true" />
        </span>
      </button>
    );
  }
  const label = `${meter.vendorName} ${meter.windowShort} usage ${meter.percent}%`;
  const tone = meter.full ? "full" : meter.warning ? "warning" : "normal";
  return (
    <button type="button" aria-label={label} title={label} className={cn(ITEM, "hourglass-trigger touch-target")} {...rest}>
      <span className={TILE}>
        <QuotaHourglass data-testid="rail-usage-icon" percent={meter.percent} tone={tone} className="size-4" />
      </span>
    </button>
  );
}

function RailUsage({ meter, quota, quotaFetchable, quotaReady }: Pick<FooterProps, "meter" | "quota" | "quotaFetchable" | "quotaReady">) {
  const [open, setOpen] = useState(false);
  const current = useServerInfo().currentQuota === true;
  const { rows, statuses, loading } = useFetchedQuota(useHubQueryClient(), useClient(), {
    enabled: open && quotaFetchable && quotaReady === true,
    preload: current && quotaReady === true,
    current,
  });
  const triggerMeter = useMemo(() => current ? quotaMeterOf(rows) : meter, [current, rows, meter]);
  const blocks = useMemo(() => current ? rows : rows.length ? [...quota, ...rows] : quota, [current, quota, rows]);
  return <QuotaPopover quota={blocks} statuses={current ? statuses : undefined} loading={loading} open={open} onOpenChange={setOpen} side="right" align="end" trigger={<UsageTrigger meter={triggerMeter} />} />;
}

export function SidebarFooter(props: FooterProps) {
  const account = useClippedTitle("Account");
  const reminder = useUpdateReminder();
  const resources = useResourcesAttention();
  const update = reminder && `Update to v${reminder.latestVersion}`;
  return <div className="flex items-center gap-1 py-2">
    <button aria-label="Account" title={account.title} className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-pill pl-3 text-minor hover:bg-list-hover" onClick={props.onOpenAccount}>
      <User className="size-4 shrink-0" /><span ref={account.ref} className="truncate">Account</span>
    </button>
    {update && <button className={ITEM} aria-label={update} title={update} onClick={props.onOpenUpdates}><Download className="size-4" /></button>}
    <RailUsage {...props} />
    <button className={cn(ITEM, "relative")} data-settings-trigger title="Settings" aria-label={resources.attention ? `Settings (${resources.heldCount} to review)` : "Settings"}
      data-state={props.settingsOpen ? "open" : "closed"} onClick={props.onOpenSettings}>
      <Settings className="size-4" />
      {resources.attention && <span className="absolute top-1 right-1 size-2 rounded-full bg-attention" />}
    </button>
  </div>;
}
