import { useState } from "react";
import type { HubClient } from "../../client.ts";
import type { RouterHost } from "../../router-host.ts";
import { TargetIconButton } from "../../ui/button.tsx";
import { Empty, LoadFailed } from "../../ui/empty.tsx";
import { Loader } from "../../ui/loader.tsx";
import { Popover, PopoverTrigger, TargetFloatHeading, TargetFloatRow, TargetPopoverContent } from "../../ui/popover.tsx";
import { useScrollArea } from "../../ui/scroll-area.ts";
import { Cable } from "../../ui/target-icons.ts";
import { Toast, ToastPlace } from "../../ui/toast.tsx";
import { useRouterCapabilities } from "./use-router-capabilities.ts";

/** What Router may use on the computer that it runs on. Give it the key of that computer, so that nothing of the last one stays. */
export function RouterCapabilities({ host, client, onOpenSettings }: { host: RouterHost; client: HubClient; onOpenSettings: () => void }) {
  const [isOpen, setOpen] = useState(false);
  const list = useScrollArea<HTMLDivElement>();
  const { switches, state, isFetching, retry, hasUnsaved, dismiss } = useRouterCapabilities(host, client, isOpen);
  return (
    <>
      <Popover open={isOpen} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <TargetIconButton aria-label="Capabilities"><Cable /></TargetIconButton>
        </PopoverTrigger>
        <TargetPopoverContent
          align="end"
          aria-label="Capabilities"
          onCloseAutoFocus={(event) => {
            if (document.activeElement?.closest('[role="dialog"]')) event.preventDefault();
          }}
        >
          <div className="nw-capabilities flex flex-col p-1">
            <TargetFloatHeading>Capabilities</TargetFloatHeading>
            <div ref={list} className="min-h-0 flex-1">
              {state === "loading" && <Loader size="page" />}
              {state === "away" && <Empty>{`${host.name} is offline`}</Empty>}
              {state === "failed" && <LoadFailed onRetry={retry} busy={isFetching}>Couldn’t load capabilities</LoadFailed>}
              {switches?.length === 0 && <Empty>Nothing installed</Empty>}
              {switches?.map(({ key, name, value, isOn, turn }) => (
                isOn === null ? <TargetFloatRow key={key} name={name} value={value} /> : <TargetFloatRow key={key} name={name} value={value} checked={isOn} onCheckedChange={turn} />
              ))}
            </div>
            <TargetFloatRow name="Open in Settings" onOpen={() => { setOpen(false); onOpenSettings(); }} />
          </div>
        </TargetPopoverContent>
      </Popover>
      {hasUnsaved && <ToastPlace><Toast id="capabilities" kind="error" onDismiss={dismiss}>Couldn’t save the change</Toast></ToastPlace>}
    </>
  );
}
