import { TargetSettingsRow } from "../../components/SettingsList.tsx";
import type { ComputerRenameApi, RelayDraftApi } from "../../settings-drafts.ts";
import type { DeviceSettings } from "../../settings-model.ts";
import { TargetPanel } from "../../ui/panel.tsx";
import { GroupTitle } from "../../ui/row.tsx";
import { Strip } from "../../ui/strip.tsx";
import { AccountGroup } from "./AccountGroup.tsx";
import { ComputerRow } from "./ComputerRow.tsx";
import type { Computers } from "./computers-model.ts";
import { JoinRow } from "./JoinRow.tsx";

export function ComputersPage({ settings, computers, rename, relayDraft, onClose }: {
  settings: DeviceSettings;
  computers: Computers;
  rename: ComputerRenameApi;
  relayDraft: RelayDraftApi;
  onClose: () => void;
}) {
  const { status, loading, notice } = computers;
  const approvals = status?.state === "signed_in" ? status.approvals : [];
  // The first one that still needs an answer has the one blue button.
  const next = approvals.find(({ localConfirmed }) => localConfirmed !== true)?.requestId;
  const ordered = [...settings.devices.filter(({ info }) => info.self), ...settings.devices.filter(({ info }) => !info.self)];
  return (
    <TargetPanel
      place="settings"
      title="Computers"
      onClose={onClose}
      strip={notice && (
        <Strip id={notice.id} place="settings" onDismiss={notice.dismiss} {...(notice.retry ? { action: { label: "Try again", onClick: notice.retry, busy: notice.retrying } } : {})}>
          {notice.text}
        </Strip>
      )}
    >
      {approvals.length > 0 && (
        <div>
          <GroupTitle name="Waiting to join" />
          {approvals.map((approval) => <JoinRow key={approval.requestId} approval={approval} main={approval.requestId === next} computers={computers} />)}
        </div>
      )}
      {status !== null ? <AccountGroup status={status} computers={computers} relayDraft={relayDraft} /> : (
        <div>
          <GroupTitle name="Account" />
          <TargetSettingsRow label="GitHub" unknown={loading ? "loading" : "failed"} />
        </div>
      )}
      <div>
        <GroupTitle name="Your computers" />
        {ordered.map((device) => <ComputerRow key={device.key} device={device} rename={rename} computers={computers} onChanged={settings.onChanged} />)}
      </div>
    </TargetPanel>
  );
}
