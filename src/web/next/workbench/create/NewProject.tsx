import { useState } from "react";
import { canRequestClaudeCodeMode, MAX_NAME_CHARS, vendorLabel } from "../../../../shared/index.ts";
import { ApiError } from "../../../client.ts";
import { draftOf } from "../../../components/AgentRows.tsx";
import { formatModelSummary } from "../../../components/InfoTab.tsx";
import { ModelPicker } from "../../../components/ModelPicker.tsx";
import { DeviceScope } from "../../../device-scope.tsx";
import { errorLine, webErrorText } from "../../../format.ts";
import { useRefreshModelCatalogs } from "../../../models.tsx";
import { canCreateOn, useNewPmDevice, useNewPmDraft } from "../../../new-pm-draft.ts";
import type { NewPmDevice } from "../../../new-pm-draft.ts";
import { Chip } from "../../../ui/chip.tsx";
import { Confirm } from "../../../ui/confirm.tsx";
import { TargetWindow } from "../../../ui/dialog.tsx";
import { Empty } from "../../../ui/empty.tsx";
import { FormDialog, FormLine, FormSwitch } from "../../../ui/form-dialog.tsx";
import { Menu, MenuChoice } from "../../../ui/menu.tsx";
import { Strip } from "../../../ui/strip.tsx";
import { Monitor } from "../../../ui/target-icons.ts";
import { FolderChoice } from "./FolderChoice.tsx";

interface ProjectProps {
  devices: readonly NewPmDevice[];
  defaultDevice: string;
  visible: boolean;
  onClose: () => void;
  onCreated: (device: string, conversationId: number) => void;
  onProviders: (device: string) => void;
}

const title = "New project manager";

function failure(reason: unknown, name: string) {
  if (reason instanceof ApiError && (reason.code === "timeout" || reason.code === "network" || reason.code === "device_offline" || (!reason.code && !reason.status))) {
    return `Not created, ${name} didn’t answer`;
  }
  return `Not created, ${webErrorText(reason).text}`;
}

export function NewProject(props: ProjectProps) {
  const choice = useNewPmDevice(props.devices, props.defaultDevice);
  const { device } = choice;
  if (!device) return (
    <TargetWindow open={props.visible} label={title} onClose={props.onClose}>
      <Empty action={{ label: "Close", onClick: props.onClose }}>Computer unavailable</Empty>
    </TargetWindow>
  );
  return (
    <DeviceScope client={device.client} server={device.server}>
      <ProjectForm device={device} choice={choice} project={props} />
    </DeviceScope>
  );
}

export function ProjectForm({ device, choice, project }: {
  device: NewPmDevice;
  choice: ReturnType<typeof useNewPmDevice>;
  project: ProjectProps;
}) {
  const { pendingDevice, setPendingDevice, confirmSwitch, setKey } = choice;
  const target = project.devices.find(item => item.key === pendingDevice);
  const [models, setModels] = useState(false);
  const [mode, setMode] = useState<{ client: NewPmDevice["client"]; bootId: string; confirmed: boolean } | null>(null);
  const refresh = useRefreshModelCatalogs();
  const draft = useNewPmDraft({
    mobile: false,
    switching: pendingDevice !== null,
    canWrite: codeMode => canCreateOn(device, codeMode),
    onCreated: id => {
      if (device.canReceiveCreated?.() !== false) project.onCreated(device.key, id);
      else project.onClose();
    },
    failure: reason => failure(reason, device.name),
    folderFailure: webErrorText,
  });
  const { agentCatalog, allCatalogs, agentResult, providerNotice, locked, picking, writable, error } = draft;
  const setting = agentResult.ok ? agentResult.setting : null;
  const supportedVendor = canRequestClaudeCodeMode(draft.agent.vendor);
  const requested = mode?.confirmed === true;
  const changed = mode && (mode.client !== device.client || mode.bootId !== device.bootId);
  const available = supportedVendor && canCreateOn(device, true) && !changed;
  if (mode && !requested && !available) setMode(null);
  const modeNotice = supportedVendor && (device.server.pmCodeMode !== "bootId" || !device.bootId)
    ? `Update Bellwood on ${device.name} to request Code Mode.`
    : requested && changed ? "The computer changed or restarted. Turn the request off and back on to confirm again."
    : requested && !available ? "Code Mode is unavailable. Turn off the request or restore the previous selection." : null;
  const resetComputer = () => {
    setMode(null);
    draft.resetComputer();
  };
  const nameError = [...draft.name.trim()].length > MAX_NAME_CHARS ? `Keep the name under ${MAX_NAME_CHARS} characters` : draft.nameProblem;
  const providers = () => {
    setModels(false);
    project.onProviders(device.key);
  };
  const switchTo = (next: NewPmDevice) => {
    if (next.key === device.key || locked || picking || !canCreateOn(next)) return;
    if (draft.dirty || requested) return setPendingDevice(next.key);
    resetComputer();
    setKey(next.key);
  };
  const notice = !writable ? `${device.name} is unavailable` : providerNotice ?? (error ? errorLine(error) : null);
  return (
    <>
      <FormDialog
        open={project.visible}
        title={title}
        busy={locked}
        closeWhileBusy
        ready={draft.canSubmit && !picking && !models && pendingDevice === null && (!mode || (requested && available))}
        error={locked ? null : notice}
        errorAction={writable && providerNotice ? { label: "Settings", onClick: providers } : undefined}
        onSubmit={() => {
          // A retry must keep the submitted provider even if the default changes.
          draft.setAgent(draft.agent);
          void draft.submit(mode?.bootId);
        }}
        onClose={project.onClose}
        chips={
          <>
            <Menu side="top" trigger={<Chip icon={Monitor} disabled={locked || picking}>{device.name}</Chip>}>
              {project.devices.map(item => (
                <MenuChoice key={item.key} name={item.name} checked={device.key === item.key}
                  disabled={!canCreateOn(item)} end={canCreateOn(item) ? undefined : "Offline"} onSelect={() => switchTo(item)} />
              ))}
            </Menu>
            <FolderChoice draft={draft} />
            <ModelPicker
              id={`new-project:${device.key}`}
              trigger={<Chip aria-label="Model" disabled={locked || picking}>{setting ? formatModelSummary(setting, agentCatalog) : "Model"}</Chip>}
              open={models}
              onOpenChange={open => { setModels(open); if (open) refresh(); }}
              value={setting}
              catalogs={allCatalogs}
              onSave={async next => {
                if (next) draft.setAgent(draftOf(next, allCatalogs.find(catalog => catalog.vendor === next.vendor)));
              }}
              onSignIn={providers}
              onManageProviders={providers}
            />
          </>
        }
      >
        <FormLine label="Name" aria-invalid={!!nameError} value={draft.name} onChange={event => draft.setName(event.target.value)} />
        {nameError && <Strip place="window">{nameError}</Strip>}
        <FormLine label="Memory" tall rows={3} aria-invalid={draft.personaTooLong} value={draft.persona} onChange={event => draft.setPersona(event.target.value)} />
        {draft.personaTooLong && <Strip place="window">Memory is too long</Strip>}
        {(available || requested) && (
          <FormSwitch label="Request Code Mode" checked={requested} onCheckedChange={on => {
            draft.clearError();
            setMode(on && device.bootId ? { client: device.client, bootId: device.bootId, confirmed: false } : null);
          }} />
        )}
        {writable && modeNotice && <Strip place="window" news>{modeNotice}</Strip>}
      </FormDialog>
      {mode && !requested && available && (
        <Confirm id={`code-mode:${device.key}:${mode.bootId}`} open={project.visible} verb="Already confirmed" stops={false}
          onClose={() => setMode(null)} onConfirm={() => { draft.setAgent(draft.agent); setMode({ ...mode, confirmed: true }); }}>
          Have you confirmed experimental Code Mode in {vendorLabel(draft.agent.vendor)} on {device.name}? This session may use extra tokens or fall back to ordinary tools permanently on resume.
        </Confirm>
      )}
      {pendingDevice !== null && (
        <Confirm id={`computer:${pendingDevice}`} open={project.visible} verb={target && canCreateOn(target) ? "Switch" : "Close"} out="Keep editing"
          onClose={() => setPendingDevice(null)} onConfirm={() => { if (confirmSwitch()) resetComputer(); }}>
          {target && canCreateOn(target)
            ? `Switch to ${target.name}? This clears the folder${requested ? " and Code Mode request" : ""} and resets the model.`
            : "Computer unavailable"}
        </Confirm>
      )}
    </>
  );
}
