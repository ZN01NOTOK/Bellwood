import { StatusShimmer } from "./StatusShimmer.tsx";
import { memo, useCallback, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import type { AgentVendor } from "../../shared/index.ts";
import type { HubClient } from "../client.ts";
import type { RouterHost } from "../router-host.ts";
import { Button } from "../ui/button.tsx";
import { SlidersHorizontal } from "../ui/icons.ts";
import { Popover, PopoverTrigger } from "../ui/popover.tsx";
import { CapabilitiesPanel } from "./CapabilitiesPanel.tsx";
import { ComposerPopoverContent } from "./ComposerPopoverParts.tsx";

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
  const restoreSettingsFocus = useRef(false);
  useLayoutEffect(() => {
    if (!open) restoreSettingsFocus.current = false;
  }, [open]);
  const settingsRef = useCallback((button: HTMLButtonElement | null) => {
    if (!button) return;
    if (restoreSettingsFocus.current) button.focus({ preventScroll: true });
    // Ref cleanup runs before the host-specific subtree loses its focused node.
    return () => { restoreSettingsFocus.current = document.activeElement === button; };
  }, []);

  const handleOpenSettings = () => {
    flushSync(() => setOpen(false));
    onOpenSettings?.();
  };
  const settingsAction = onOpenSettings && (
    <Button ref={settingsRef} type="button" variant="ghost" size="sm" className="info-toolbar-action shrink-0" onClick={handleOpenSettings}>
      Open in Settings
    </Button>
  );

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
        <div className="composer-capability-body grid min-h-0 flex-1 grid-cols-1 content-start gap-2 overflow-y-auto overscroll-y-contain p-3">
          {routerHost.resolving || !routerHost.ready ? (
            <>
              {settingsAction && <div className="flex justify-end">{settingsAction}</div>}
              <div role="status" className="flex items-center justify-center gap-2 py-8 text-minor text-muted-foreground">
                <StatusShimmer text="Loading…" />
              </div>
            </>
          ) : (
            <CapabilitiesPanel
              key={`${routerHost.key}:router`}
              scope={{ kind: "router" }}
              client={client}
              lead={lead}
              compact
              toolbarAction={settingsAction}
            />
          )}
        </div>
      </ComposerPopoverContent>
    </Popover>
  );
});
