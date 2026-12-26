import { StatusShimmer } from "./StatusShimmer.tsx";
import { TriangleAlert } from "../ui/icons.ts";
import { BusyIcon } from "../ui/status-glyphs.tsx";
import { useEffect, useRef, type ReactNode } from "react";
import type { ConversationId } from "../../shared/index.ts";
import { DeviceScope } from "../device-scope.tsx";
import type { DeviceKey } from "../devices.ts";
import { errorLine, errorTitle, type ErrorLike } from "../format.ts";
import { canCreateOn, useNewPmDevice, useNewPmDraft, type NewPmDevice } from "../new-pm-draft.ts";
import { DiscardConfirmDialog } from "../unsaved-guard.tsx";
import { Button } from "../ui/button.tsx";
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogForm } from "../ui/dialog.tsx";
import { Input, Textarea } from "../ui/input.tsx";
import { cn } from "../lib/utils.ts";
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

function FormNotice({ error, children }: { error?: ErrorLike; children?: ReactNode }) {
  return (
    <p
      role={error ? "alert" : "status"}
      title={error ? errorTitle(error) : undefined}
      className={cn("text-minor px-4 pb-2", error ? "text-danger [overflow-wrap:anywhere]" : "flex items-center gap-2 text-foreground")}
    >
      {error ? errorLine(error) : children}
    </p>
  );
}

function NewPmForm({
  renderDeviceRow,
  switchConfirmation,
  canWrite,
  onCreated,
  onManageProviders,
}: {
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
  } = useNewPmDraft({ mobile: true, switching: switchConfirmation !== null, canWrite, onCreated });

  return (
    <DialogForm className="gap-0" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
      <DialogBody className="mx-0 my-0 px-4 py-4">
        <div className="info-list grid grid-cols-1">
          <div className="flex items-center gap-3 pb-3">
            <div className="min-w-0 flex-1">
              <Input
                aria-label="Name"
                placeholder="Name"
                value={name}
                autoFocus={false}
                autoComplete="off"
                aria-invalid={nameProblem !== null}
                onChange={(e) => setName(e.target.value)}
              />
              {nameProblem && <RowError error={nameProblem} />}
            </div>
          </div>
          <SettingsGroup label="Project manager">
            {renderDeviceRow(protectEdits)}
            <SettingsRow label="Main folder" stacked error={pickError}>
              {(id) => (
                <div className="flex items-center min-w-0 flex-1 gap-4.5">
                  <Input
                    id={id}
                    value={folder}
                    autoComplete="off"
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    placeholder="Optional"
                    className="min-w-0 flex-1 h-7.5"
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
                  stacked
                  {...(onManageProviders !== undefined ? { onManageProviders } : {})}
                />
              </section>
              <Textarea
                aria-label="Memory"
                placeholder="Memory"
                rows={3}
                aria-invalid={personaTooLong}
                className="mt-2 max-h-[60vh] min-h-20 font-mono text-minor placeholder:font-sans"
                value={persona}
                onChange={(e) => setPersona(e.target.value)}
              />
              {personaTooLong && <RowError>Memory is too long</RowError>}
            </CollapsibleGroup>
          </SettingsGroup>
        </div>
      </DialogBody>
      {providerNotice !== null && (
        <FormNotice>
          <TriangleAlert className="size-4 shrink-0 text-warn-foreground" aria-hidden="true" />
          <span className="min-w-0 flex-1">{providerNotice}</span>
          {onManageProviders !== undefined && (
            <InfoAction className="shrink-0" onClick={onManageProviders}>
              Manage providers…
            </InfoAction>
          )}
        </FormNotice>
      )}
      {error && <FormNotice error={error} />}
      <DialogFooter className={cn("border-t border-border bg-panel px-4 py-3", submitted?.created && "text-minor wrap-anywhere")}>
        {submitted?.created ? (
          <p role="status" className="flex-1">
            Created “{submitted.name.trim()}”.{dirty && " Copy your unsent changes before closing."}
          </p>
        ) : (
          <Button type="submit" disabled={!canSubmit} className="h-11 w-full">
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
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        title="New project manager"
        fullScreen

        onOpenAutoFocus={(e) => e.preventDefault()}
      >
        {open && (
          <DevicePicker
            key={defaultDevice}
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
  devices,
  defaultDevice,
  onCreated,
  onManageProviders,
}: {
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
            <SelectTrigger ref={trigger} id={id} aria-label="Device" variant="plain" >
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
