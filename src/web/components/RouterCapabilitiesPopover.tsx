import { memo, useState } from "react";
import { flushSync } from "react-dom";
import type { AgentVendor } from "../../shared/index.ts";
import type { HubClient } from "../client.ts";
import type { RouterHost } from "../router-host.ts";
import { Button } from "../ui/button.tsx";
import { Loader2, SlidersHorizontal } from "../ui/icons.ts";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover.tsx";
import { CapabilitiesPanel } from "./CapabilitiesPanel.tsx";

export interface RouterCapabilitiesPopoverProps {
  routerHost: RouterHost;
  client: HubClient;
  lead: AgentVendor | null;
  onOpenSettings?: () => void;
}

export const RouterCapabilitiesPopover = memo(function RouterCapabilitiesPopover({
  routerHost,
  client,
  lead,
  onOpenSettings,
}: RouterCapabilitiesPopoverProps) {
  const [open, setOpen] = useState(false);
  const hostLabel = routerHost.resolving
    ? "Connecting…"
    : !routerHost.self && routerHost.status !== "online"
      ? `Connecting to ${routerHost.name}…`
      : `Hosted on ${routerHost.name}`;

  const handleOpenSettings = () => {
    flushSync(() => setOpen(false));
    onOpenSettings?.();
  };

  return (
    <Popover open={open} onOpenChange={setOpen} modal={false}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="slot"
          aria-label="Router capabilities"
          title="Router capabilities"
          className="shrink-0 gap-2 px-3 font-normal text-foreground"
        >
          <SlidersHorizontal className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className="@max-[34rem]/chat:hidden">Capabilities</span>
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        variant="card"
        aria-label="Router capabilities"
        className="flex max-h-[min(34rem,var(--radix-popover-content-available-height))] w-[min(26rem,var(--radix-popover-content-available-width))] max-w-[min(26rem,var(--radix-popover-content-available-width))] flex-col overflow-hidden p-0"
      >
        <header className="flex h-11 shrink-0 items-center justify-between gap-3 border-b border-border bg-background px-4">
          <div className="flex min-w-0 flex-1 items-baseline gap-2">
            <h2 className="shrink-0 text-minor font-semibold text-foreground">Capabilities</h2>
            {routerHost.multiDevice && (
              <span title={hostLabel} className="min-w-0 truncate text-xs text-muted-foreground">
                {hostLabel}
              </span>
            )}
          </div>
          {onOpenSettings !== undefined && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-7 shrink-0 px-2 text-xs font-normal text-muted-foreground hover:text-foreground"
              onClick={handleOpenSettings}
            >
              Open in Settings
            </Button>
          )}
        </header>
        <div className="settings-ui settings-sheet min-h-0 flex-1 overflow-y-auto px-4 py-3">
          {routerHost.resolving || !routerHost.ready ? (
            <div role="status" className="flex items-center justify-center gap-2 py-8 text-minor text-muted-foreground">
              <Loader2 className="size-4" aria-hidden="true" />
              <span>Loading…</span>
            </div>
          ) : (
            <CapabilitiesPanel
              key={`${routerHost.key}:router`}
              scope={{ kind: "router" }}
              client={client}
              lead={lead}
            />
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
});
