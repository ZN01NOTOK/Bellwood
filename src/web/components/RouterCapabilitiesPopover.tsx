import { StatusShimmer } from "./StatusShimmer.tsx";
import { memo, useState } from "react";
import { flushSync } from "react-dom";
import type { AgentVendor } from "../../shared/index.ts";
import type { HubClient } from "../client.ts";
import type { RouterHost } from "../router-host.ts";
import { Button } from "../ui/button.tsx";
import { SlidersHorizontal } from "../ui/icons.ts";
import { Popover, PopoverTrigger } from "../ui/popover.tsx";
import { CapabilitiesPanel } from "./CapabilitiesPanel.tsx";
import { ComposerPopoverContent, ComposerPopoverHeading } from "./ComposerPopoverParts.tsx";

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
      <ComposerPopoverContent
        align="end"
        aria-label="Router capabilities"
        className="flex max-h-[min(34rem,var(--radix-popover-content-available-height))] w-104 flex-col overflow-hidden"
      >
        <ComposerPopoverHeading
          title="Capabilities"
          className="mx-2 min-h-12"
          action={onOpenSettings !== undefined && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-8 shrink-0 px-2 type-meta-action text-muted-foreground hover:text-foreground"
              onClick={handleOpenSettings}
            >
              Open in Settings
            </Button>
          )}
        />
        <div className="composer-capability-body grid min-h-0 flex-1 content-start gap-2 overflow-y-auto overscroll-y-contain px-3 pb-3">
          {routerHost.resolving || !routerHost.ready ? (
            <div role="status" className="flex items-center justify-center gap-2 py-8 text-minor text-muted-foreground">
              <StatusShimmer text="Loading…" />
            </div>
          ) : (
            <CapabilitiesPanel
              key={`${routerHost.key}:router`}
              scope={{ kind: "router" }}
              client={client}
              lead={lead}
              compact
            />
          )}
        </div>
      </ComposerPopoverContent>
    </Popover>
  );
});
