import { StatusShimmer } from "./StatusShimmer.tsx";
import { TriangleAlert } from "../ui/icons.ts";
import { BusyIcon } from "../ui/status-glyphs.tsx";
import { useEffect, useRef, type ReactNode } from "react";
import type { ConversationId } from "../../shared/index.ts";
import { DeviceScope } from "../device-scope.tsx";
import type { DeviceKey } from "../devices.ts";
import { errorLine, errorTitle, type ErrorLike } from "../format.ts";
import { canCreateOn, useNewPmDevice, useNewPmDraft, type NewPmDevice } from "../new-pm-draft.ts";
import { cn } from "../lib/utils.ts";
import { useMobileShell } from "../shell-layout.ts";
import { DiscardConfirmDialog } from "../unsaved-guard.tsx";
import { Button } from "../ui/button.tsx";
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogForm } from "../ui/dialog.tsx";
import { Input, Textarea } from "../ui/input.tsx";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select.tsx";
import { CollapsibleGroup, InfoAction, RowError, SettingsGroup, SettingsRow } from "./SettingsList.tsx";
import { AgentRows } from "./AgentRows.tsx";

export type { NewPmDevice } from "../new-pm-draft.ts";

function discardMessage(submitted: ReturnType<typeof useNewPmDraft>["submitted"], error: ErrorLike | null): string {
  if (submitted?.created) return "Project created. Switching discards only your unsent edits.";
  if (submitted) return "Switching discards edits but won’t cancel creation.";
  if (error) return "Creation failed. Switching devices discards your draft.";
  return "Switching devices will discard your unsaved changes.";
}

function NewPmForm({
  mobile,
  renderDeviceRow,
  switchConfirmation,
  canWrite,
  onCreated,
  onManageProviders,
}: {
  mobile: boolean;
  renderDeviceRow: (confirmSwitch: boolean) => ReactNode;
  switchConfirmation: { onKeep: () => void; onDiscard: () => void } | null;
  canWrite: () => boolean;
  onCreated: (conversationId: ConversationId) => void;
  onManageProviders?: () => void;
}) {
  const {
    name, setName, folder, setFolder, persona, setPersona, agent, setAgent,
    dirty, protectEdits, submitted, locked, nameProblem, personaTooLong, providerNotice, writable, canSubmit,
    pickFolder, picking, pickError, canPick, submit, error,
  } = useNewPmDraft({ mobile, switching: switchConfirmation !== null, canWrite, onCreated });

  return (
    <DialogForm className={mobile ? "gap-0" : "settings-ui"} onSubmit={(e) => { e.preventDefault(); void submit(); }}>
      <DialogBody className={mobile ? "mx-0 my-0 px-4 py-4" : "mb-0 scroll-py-1 pb-1"}>
        <div className="info-list grid grid-cols-1">
          <div className={mobile ? "flex items-center gap-3 pb-3" : "pb-2"}>
            <div className="min-w-0 flex-1">
              <Input
                aria-label="Name"
                placeholder="Name"
                value={name}
                autoFocus={!mobile}
                autoComplete="off"
                className={mobile ? "h-8 w-full text-minor" : "h-10 px-4 text-body"}
                aria-invalid={nameProblem !== null}
                onChange={(e) => setName(e.target.value)}
              />
              {nameProblem && <RowError error={nameProblem} />}
            </div>
          </div>
          <SettingsGroup label="Project manager">
            {renderDeviceRow(protectEdits)}
            <SettingsRow label="Main folder" stacked={mobile} error={pickError}>
              {(id) => (
                <div className={cn("flex items-center", mobile ? "min-w-0 flex-1 gap-4.5" : "new-pm-field gap-2")}>
                  <Input
                    id={id}
                    value={folder}
                    autoComplete="off"
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    placeholder="Optional"
                    className={cn("min-w-0 flex-1", mobile ? "h-7.5 text-minor" : "text-nav")}
                    onChange={(e) => setFolder(e.target.value)}
                  />
                  {canPick && (
                    <InfoAction className="shrink-0" disabled={!writable || picking || locked} onClick={() => void pickFolder()}>
                      {picking && <BusyIcon className="size-3.5" aria-hidden="true" />}
                      Choose…
                    </InfoAction>
                  )}
                </div>
              )}
            </SettingsRow>
            <CollapsibleGroup title="More settings" defaultOpen={providerNotice !== null}>
              <section aria-label="Model">
                <AgentRows
                  value={agent}
                  onChange={setAgent}
                  disabled={locked}
                  stacked={mobile}
                  {...(onManageProviders !== undefined ? { onManageProviders } : {})}
                />
              </section>
              <Textarea
                aria-label="Memory"
                placeholder="Memory"
                rows={3}
                aria-invalid={personaTooLong}
                className={cn("mt-2 max-h-[60vh]", mobile ? "min-h-20 font-mono text-minor placeholder:font-sans" : "block px-4 py-3 text-body leading-6")}
                value={persona}
                // WebKit can reveal just the caret and leave the last lines behind the footer.
                onFocus={mobile ? undefined : (event) => event.currentTarget.scrollIntoView?.({ block: "nearest" })}
                onChange={(e) => setPersona(e.target.value)}
              />
              {personaTooLong && <RowError>Memory is too long</RowError>}
            </CollapsibleGroup>
          </SettingsGroup>
        </div>
      </DialogBody>
      {providerNotice !== null && (
        <p role="status" className={cn("flex items-center gap-2 text-minor text-foreground", mobile && "px-4 pb-2")}>
          <TriangleAlert className="size-4 shrink-0 text-warn-foreground" aria-hidden="true" />
          <span className="min-w-0 flex-1">{providerNotice}</span>
          {onManageProviders !== undefined && (
            <InfoAction className="shrink-0" onClick={onManageProviders}>
              Manage providers…
            </InfoAction>
          )}
        </p>
      )}
      {error && (
        <p role="alert" title={errorTitle(error)} className={cn("text-minor text-danger [overflow-wrap:anywhere]", mobile ? "px-4 pb-2" : "max-h-24 shrink-0 overflow-y-auto")}>
          {errorLine(error)}
        </p>
      )}
      <DialogFooter className={mobile ? "border-t border-border bg-panel px-4 py-3" : undefined}>
        {submitted?.created ? (
          <p role="status" className="flex-1 text-minor wrap-anywhere">
            Created “{submitted.name.trim()}”.{dirty && " Copy your unsent changes before closing."}
          </p>
        ) : (
          <Button type="submit" disabled={!canSubmit} className={mobile ? "h-11 w-full" : "min-w-20 text-nav"}>
            {locked ? <StatusShimmer text="Creating…" /> : "Create"}
          </Button>
        )}
      </DialogFooter>
      {switchConfirmation && (
        <DiscardConfirmDialog open message={discardMessage(submitted, error)} {...switchConfirmation} />
      )}
    </DialogForm>
  );
}

export function NewPmDialog({
  open,
  devices,
  defaultDevice,
  onOpenChange,
  onCreated,
  onManageProviders,
}: {
  open: boolean;
  devices: readonly NewPmDevice[];
  defaultDevice: DeviceKey;
  onOpenChange: (open: boolean) => void;
  onCreated: (device: DeviceKey, conversationId: ConversationId) => void;
  onManageProviders?: (device: DeviceKey) => void;
}) {
  const mobile = useMobileShell();
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        title="New project manager"
        fullScreen={mobile}
        className={mobile ? undefined : "new-pm settings-subsurface"}
        onKeyDownCapture={mobile ? undefined : (event) => {
          // React capture follows portaled menus. Typing in a field alone is not keyboard navigation.
          if (event.key !== "Tab" && event.target instanceof Element && event.target.matches("input, textarea")) return;
          event.currentTarget.setAttribute("data-keyboard-focus", "");
        }}
        onPointerDownCapture={mobile ? undefined : (event) => event.currentTarget.removeAttribute("data-keyboard-focus")}
        onOpenAutoFocus={mobile ? (e) => e.preventDefault() : undefined}
      >
        {open && (
          <DevicePicker
            key={defaultDevice}
            mobile={mobile}
            devices={devices}
            defaultDevice={defaultDevice}
            onCreated={onCreated}
            {...(onManageProviders !== undefined ? { onManageProviders } : {})}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

function DevicePicker({
  mobile,
  devices,
  defaultDevice,
  onCreated,
  onManageProviders,
}: {
  mobile: boolean;
  devices: readonly NewPmDevice[];
  defaultDevice: DeviceKey;
  onCreated: (device: DeviceKey, conversationId: ConversationId) => void;
  onManageProviders?: (device: DeviceKey) => void;
}) {
  const { device, setKey, pendingDevice, setPendingDevice, confirmSwitch } = useNewPmDevice(devices, defaultDevice);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (pendingDevice === null) return;
    const source = trigger.current;
    return () => source?.focus();
  }, [pendingDevice]);
  if (!device) return <p role="status">Computer unavailable</p>;
  const renderDeviceRow = (confirmSwitch: boolean) =>
    devices.length > 1 ? (
      <SettingsRow label="Device">
        {(id) => (
          <Select value={device.key} onValueChange={confirmSwitch ? setPendingDevice : setKey}>
            <SelectTrigger ref={trigger} id={id} aria-label="Device" variant="plain" title={mobile ? undefined : device.name}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent onKeyDown={(event) => {
              // Chromium can apply the option's Enter to the newly focused Keep editing button.
              if (confirmSwitch && event.key === "Enter") event.preventDefault();
            }}>
              {devices.map((d) => (
                <SelectItem key={d.key} value={d.key} disabled={d.status !== "online"}>
                  {d.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
      </SettingsRow>
    ) : null;
  return (
    <DeviceScope client={device.client} server={device.server}>
      <NewPmForm
        key={device.key}
        mobile={mobile}
        renderDeviceRow={renderDeviceRow}
        switchConfirmation={pendingDevice === null ? null : {
          onKeep: () => setPendingDevice(null),
          onDiscard: confirmSwitch,
        }}
        canWrite={() => canCreateOn(device)}
        onCreated={(conversationId) => { if (device.canReceiveCreated?.() !== false) onCreated(device.key, conversationId); }}
        {...(onManageProviders !== undefined ? { onManageProviders: () => onManageProviders(device.key) } : {})}
      />
    </DeviceScope>
  );
}
