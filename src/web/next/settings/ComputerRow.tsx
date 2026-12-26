import { useRef } from "react";
import { TargetSettingsRow } from "../../components/SettingsList.tsx";
import { isReadOnly } from "../../devices.ts";
import type { DeviceView } from "../../devices.ts";
import type { ComputerRenameApi } from "../../settings-drafts.ts";
import { TargetIconButton } from "../../ui/button.tsx";
import { Menu, MenuItem } from "../../ui/menu.tsx";
import { MoreHorizontal } from "../../ui/target-icons.ts";
import type { Computers } from "./computers-model.ts";
import { RenameLine } from "./RenameLine.tsx";
import { useKeptFocus } from "./version-check.ts";

export function ComputerRow({ device, rename, computers, onChanged }: { device: DeviceView; rename: ComputerRenameApi; computers: Computers; onChanged: () => void }) {
  const { key, info, status } = device;
  const { locked, asksRemove, removing, ask, keep: keepComputer, remove } = computers;
  const control = useRef<HTMLElement | null>(null);
  const keep = (element: HTMLElement | null) => { control.current = element; };
  const isEditing = rename.rename?.deviceKey === key;
  useKeptFocus(control, String(isEditing));
  const isOffline = !info.self && isReadOnly(status);

  if (isEditing) return <RenameLine device={device} rename={rename} off={locked || isOffline} fieldRef={keep} onChanged={onChanged} />;
  return (
    <TargetSettingsRow
      label={info.name}
      value={info.self ? "This computer" : isOffline ? "Offline" : undefined}
      control={(
        <Menu align="end" trigger={<TargetIconButton ref={keep} quiet aria-label={`More for ${info.name}`} disabled={locked}><MoreHorizontal /></TargetIconButton>}>
          {!isOffline && <MenuItem name="Rename" onSelect={() => rename.start(key, info.name)} />}
          {!info.self && <MenuItem name="Remove" onSelect={() => ask({ kind: "remove", key })} />}
        </Menu>
      )}
      question={asksRemove === key ? { id: `remove:${key}`, text: `Remove ${info.name}?`, verb: "Remove", busy: removing, onConfirm: remove, onCancel: keepComputer } : null}
    />
  );
}
