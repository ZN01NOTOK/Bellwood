import { StatusShimmer } from "./StatusShimmer.tsx";
import { TriangleAlert } from "../ui/icons.ts";
import { BusyIcon } from "../ui/status-glyphs.tsx";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  MAX_PERSONA_BYTES,
  isSelectable,
  normalizeName,
  utf8Bytes,
  type ConversationId,
  type ServerInfo,
} from "../../shared/index.ts";
import type { HubClient } from "../client.ts";
import { DeviceScope, useClient } from "../device-scope.tsx";
import type { DeviceKey, DeviceStatus } from "../devices.ts";
import { errorText, nameError, errorLine, errorTitle, type ErrorLike } from "../format.ts";
import { cn } from "../lib/utils.ts";
import { useModelCatalog, useModelCatalogs } from "../models.tsx";
import { useServerInfo } from "../server-info.tsx";
import { useMobileShell } from "../shell-layout.ts";
import { DiscardConfirmDialog } from "../unsaved-guard.tsx";
import { Button } from "../ui/button.tsx";
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogForm } from "../ui/dialog.tsx";
import { Input, Textarea } from "../ui/input.tsx";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select.tsx";
import { AgentRows, draftOf, settingOf, type AgentDraft } from "./AgentRows.tsx";
import { CollapsibleGroup, InfoAction, RowError, SettingsGroup, SettingsRow } from "./SettingsList.tsx";
import { newPmDefaultVendor, newPmProviderNotice } from "./new-pm-provider.ts";

export interface NewPmDevice {
  key: DeviceKey;
  name: string;
  status: DeviceStatus;
  client: HubClient;
  canWrite?: () => boolean;
  canReceiveCreated?: () => boolean;
  server: ServerInfo;
}

interface Submission {
  name: string;
  folder: string;
  persona: string;
  created: boolean;
}

function discardMessage(submitted: Submission | null, error: ErrorLike | null): string {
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
  const client = useClient();
  const allCatalogs = useModelCatalogs();
  const [name, setName] = useState("");
  const [folder, setFolder] = useState("");
  const [pickedAgent, setAgent] = useState<AgentDraft | null>(null);
  const defaultVendor = newPmDefaultVendor(allCatalogs);
  const defaultAgent = useMemo(() => draftOf({ vendor: defaultVendor, model: null, effort: null }), [defaultVendor]);
  const agent = pickedAgent ?? defaultAgent;
  const [persona, setPersona] = useState("");
  const [submitted, setSubmitted] = useState<Submission | null>(null);
  const locked = submitted !== null;
  const dirty = submitted
    ? name !== submitted.name || folder !== submitted.folder || persona !== submitted.persona
    : name !== "" || folder !== "" || persona !== "" || agent.vendor !== defaultVendor ||
      agent.modelChoice !== defaultAgent.modelChoice || agent.customModel !== "" || agent.effort !== "";
  const [desktopDraft, setDesktopDraft] = useState(!mobile);
  if (!mobile && !desktopDraft) setDesktopDraft(true);
  const protectEdits = desktopDraft && dirty;
  const keepOpen = switchConfirmation !== null || (locked && protectEdits);
  const successAction = useRef<"keep" | "navigate" | null>(null);
  useLayoutEffect(() => {
    successAction.current = keepOpen ? "keep" : "navigate";
    return () => { successAction.current = null; };
  }, [keepOpen]);
  const [error, setError] = useState<ErrorLike | null>(null);
  const [picking, setPicking] = useState(false);
  const [pickError, setPickError] = useState<ErrorLike | null>(null);
  const canPick = useServerInfo().folderPicker;

  const cleanName = normalizeName(name);
  const nameProblem = nameError(name);
  const personaTooLong = utf8Bytes(persona) > MAX_PERSONA_BYTES;
  const agentCatalog = useModelCatalog(agent.vendor);
  const agentResult = settingOf(agent, agentCatalog);
  const vendorUsable = isSelectable(agentCatalog.availability);
  const writable = canWrite();
  const canSubmit = writable && cleanName !== null && !personaTooLong && agentResult.ok && vendorUsable && !locked;
  const providerNotice = newPmProviderNotice(agentCatalog, allCatalogs);

  const pickFolder = async () => {
    if (!canWrite()) return;
    setPicking(true);
    setPickError(null);
    try {
      const startDir = folder.trim();
      const { path } = await client.postPickFolder(startDir ? { startDir } : {});
      if (path !== null) setFolder(path);
    } catch (err) {
      setPickError(errorText(err));
    } finally {
      setPicking(false);
    }
  };

  const submit = async (e: React.SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (cleanName === null || !canSubmit || !agentResult.ok || !canWrite()) return;
    const draft = { name, folder, persona };
    setSubmitted({ ...draft, created: false });
    setError(null);
    try {
      const { vendor, model, effort } = agentResult.setting;
      const mainFolder = folder.trim();
      const res = await client.postCreatePm({
        name: cleanName,
        vendor,
        ...(model !== null ? { defaultModel: model } : {}),
        ...(effort !== null ? { effort } : {}),
        persona,
        ...(mainFolder ? { folder: mainFolder } : {}),
      });
      if (successAction.current === "keep") {
        setSubmitted({ ...draft, created: true });
      } else if (successAction.current === "navigate") {
        onCreated(res.conversationId);
        setSubmitted(null);
      }
    } catch (err) {
      setError(errorText(err));
      setSubmitted(null);
    }
  };

  return (
    <DialogForm className={mobile ? "gap-0" : "settings-ui"} onSubmit={(e) => void submit(e)}>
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
  const [key, setKey] = useState(defaultDevice);
  const [pendingDevice, setPendingDevice] = useState<DeviceKey | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (pendingDevice === null) return;
    const source = trigger.current;
    return () => source?.focus();
  }, [pendingDevice]);
  const device = devices.find((d) => d.key === key);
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
          onDiscard: () => {
            setPendingDevice(null);
            const target = devices.find((d) => d.key === pendingDevice);
            if (target?.status === "online" && target.canWrite?.() !== false) setKey(target.key);
          },
        }}
        canWrite={() => device.status === "online" && device.canWrite?.() !== false}
        onCreated={(conversationId) => { if (device.canReceiveCreated?.() !== false) onCreated(device.key, conversationId); }}
        {...(onManageProviders !== undefined ? { onManageProviders: () => onManageProviders(device.key) } : {})}
      />
    </DeviceScope>
  );
}
