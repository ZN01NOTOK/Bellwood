import { useState } from "react";
import type { ProviderStatusItem } from "../../../shared/index.ts";
import { TargetCodeBlock } from "../../components/CodeBlock.tsx";
import { TargetSettingsRow } from "../../components/SettingsList.tsx";
import { errorLine } from "../../format.ts";
import type { ProvidersSettingModel } from "../../settings-model.ts";
import { TargetButton, TargetIconButton } from "../../ui/button.tsx";
import { Loader } from "../../ui/loader.tsx";
import { Download, X } from "../../ui/target-icons.ts";

export function ProviderJob({ item, model, off, named = true }: {
  item: ProviderStatusItem | null;
  model: ProvidersSettingModel;
  off: boolean;
  /** False on a page that already carries the name of the provider. */
  named?: boolean;
}) {
  const [show, setShow] = useState(false);
  const job = item ? item.job : model.status?.gitJob;
  const running = job?.phase === "running";
  const progress = running ? job.progressLine : null;
  const error = item ? model.rowErrors[item.vendor] : model.gitError ?? (job?.phase === "failed" ? job.error : null);
  const locked = off || !!model.busyKey;
  const label = item?.label ?? "Git";
  return (
    <>
      <TargetSettingsRow label={named ? label : "Version"} error={error ? errorLine(error) : null}
        busy={!!progress} value={progress || (running || model.busyKey === `install:${item?.vendor}` ? <Loader size="button" /> : item && !item.installed ? "Not installed" : item?.version)}
        control={running ? item && (
          <TargetIconButton quiet aria-label={`Cancel ${label}`} disabled={locked} onClick={() => void model.cancelJob(item.vendor, { jobId: job.jobId })}><X /></TargetIconButton>
        ) : !item ? (
          <TargetButton off={locked || !model.status?.canInstallGit} busy={model.busyKey === "git"} onClick={() => void model.installGit()}>Install</TargetButton>
        ) : item.installed ? item.canUpdate && (
          <TargetButton off={locked} busy={model.busyKey === `update:${item.vendor}`} onClick={() => void model.update(item.vendor)}>Update</TargetButton>
        ) : (
          <TargetIconButton quiet aria-label={`Install ${label}`} disabled={locked || !item.canInstall} onClick={() => void model.install(item.vendor)}><Download /></TargetIconButton>
        )} />
      {job?.phase === "failed" && job.logTail.trim() && (
        <>
          <TargetSettingsRow label={job.kind === "update" ? "Update log" : "Install log"} expanded={show} onOpen={() => setShow(!show)} />
          {show && <TargetCodeBlock name={label} code={job.logTail} />}
        </>
      )}
    </>
  );
}
