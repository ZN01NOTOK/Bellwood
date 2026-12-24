import type { SettingsDeviceTarget } from "../../settings-device-target.ts";
import { useMemo, useState } from "react";
import type { HeldResourceItem } from "../../../shared/index.ts";
import { TargetSettingsRow } from "../../components/SettingsList.tsx";
import { useDeviceRead, useReadEnded } from "../../data-view.ts";
import { errorLine } from "../../format.ts";
import { useHubQueryClient } from "../../query-client.ts";
import { REASON_LABELS } from "../../resource-labels.ts";
import { RESOURCES_QUERY_KEY, useResourcesModel } from "../../resources-model.ts";
import { useSettingsDeviceTarget } from "../../settings-device-target.ts";
import { TargetIconButton } from "../../ui/button.tsx";
import { LoadFailed } from "../../ui/empty.tsx";
import { Loader } from "../../ui/loader.tsx";
import { TargetPanel } from "../../ui/panel.tsx";
import { GroupTitle } from "../../ui/row.tsx";
import { Strip } from "../../ui/strip.tsx";
import { RefreshCw } from "../../ui/target-icons.ts";
import { formatBytes } from "../../upload.ts";
import type { SettingsWindowProps } from "../views.tsx";
import { ComputerSelect } from "./ComputerSelect.tsx";
import { ResourceReview } from "./ResourceReview.tsx";
import { StorageRows } from "./StorageRows.tsx";

export function ResourcesPage({ context, onClose }: { context: Partial<SettingsWindowProps>; onClose: () => void }) {
  const target = useSettingsDeviceTarget(context.computers, context.device, { hold: true });
  return <ResourcePanel key={target.deviceKey} target={target} onClose={onClose} />;
}
export function ResourcePanel({ target, onClose }: { target: SettingsDeviceTarget; onClose: () => void }) {
  const { deviceKey } = target;
  const { writable } = useDeviceRead(deviceKey);
  const model = useResourcesModel({ deviceKey, enabled: writable });
  const { snapshot, partitioned, refreshing, refresh, cleaning, decidingKey, loadError, actionError } = model;
  const [pending, setPending] = useState<HeldResourceItem | null>(null);
  const key = useMemo(() => RESOURCES_QUERY_KEY(deviceKey), [deviceKey]);
  useReadEnded(useHubQueryClient(), key, () => setPending(null), { partly: true });
  if (pending && (!writable || !snapshot?.held.includes(pending))) setPending(null);
  const locked = !writable || cleaning || refreshing || decidingKey !== null;
  const error = actionError ?? loadError;
  const issue = !writable ? "Can’t reach " + (target.device?.info.name ?? "this computer") : error && errorLine(error);
  return (
    <TargetPanel place="settings" title="Resources" onClose={onClose}
      actions={refreshing ? <Loader size="button" /> : <TargetIconButton quiet aria-label="Refresh" disabled={locked} onClick={refresh}><RefreshCw /></TargetIconButton>}
      strip={snapshot && issue && <Strip place="settings">{issue}</Strip>}
    >
      <div><ComputerSelect target={target} /></div>
      {!snapshot ? issue ? <LoadFailed busy={refreshing} {...(writable ? { onRetry: refresh } : {})}>{issue}</LoadFailed> : <Loader size="page" /> : (
        <>
          {[partitioned.needsDecision, partitioned.kept].map((items, index) => items.length > 0 && (
            <div key={index}>
              <GroupTitle name={index ? "Kept" : "Needs review"} />
              {items.map(item => (
                <TargetSettingsRow key={item.kind + item.targetKey} label={item.label}
                  value={item.kind === "process" ? "Still running" : item.bytes === null ? REASON_LABELS[item.reason] : formatBytes(item.bytes)}
                  {...(!locked ? { onOpen: () => setPending(item) } : {})} />
              ))}
            </div>
          ))}
          {snapshot.heldTruncated && <TargetSettingsRow label="Pending items shown" value={partitioned.needsDecision.length + " of " + snapshot.attentionCount} />}
          <StorageRows key={deviceKey} model={model} snapshot={snapshot} locked={locked} />
          {pending && writable && <ResourceReview item={pending} model={model} close={() => setPending(current => current === pending ? null : current)} />}
        </>
      )}
    </TargetPanel>
  );
}
