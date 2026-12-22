import { BusyIcon } from "../ui/status-glyphs.tsx";
import { useState, type ReactNode } from "react";
import { LINK_LABELS, platformLabel, type DeviceView } from "../devices.ts";
import { useDeviceRemove, useDeviceRename, type DeviceSettings } from "../settings-model.ts";
import { Button } from "../ui/button.tsx";
import { Input } from "../ui/input.tsx";
import type { ComputerRenameApi } from "../settings-drafts.ts";
import { PlatformIcon, StatusDot, StatusText } from "./DeviceBadges.tsx";
import { InfoAction, RowError, SettingsGroup, SettingsRow } from "./SettingsList.tsx";

export type { DeviceSettings };

function RenameRow({ device, draft, onDone }: { device: DeviceView; draft: { name: string; setName: (name: string) => void }; onDone: (changed: boolean) => void }) {
  const { name, setName, clean, problem, busy, error, save } = useDeviceRename(device, () => onDone(true), draft);
  return (
    <form
      className="py-3"
      onSubmit={(e) => {
        e.preventDefault();
        void save().then((res) => {
          if (res === "unchanged") onDone(false);
        });
      }}
    >
      <div className="flex flex-wrap items-center gap-2">
        <Input
          aria-label="Device name"
          value={name}
          autoFocus
          autoComplete="off"
          className="h-7.5 basis-48 grow min-w-0 max-w-full text-minor"
          aria-invalid={problem !== null}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.stopPropagation();
              onDone(false);
            }
          }}
        />
        <div className="ml-auto flex shrink-0 items-center gap-2">
          <Button type="button" variant="ghost" size="sm" className="h-7.5" onClick={() => onDone(false)}>
            Cancel
          </Button>
          <Button type="submit" size="sm" className="h-7.5" disabled={clean === null || busy}>
            {busy && <BusyIcon aria-hidden="true" />}
            Save
          </Button>
        </div>
      </div>
      {(problem ?? error) && <RowError error={problem ?? error ?? undefined} />}
    </form>
  );
}

function DeviceMeta({ device }: { device: DeviceView }) {
  const { info } = device;
  return (
    <span className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 tabular-nums">
      <span className="inline-flex items-center gap-1.5">
        <StatusDot status={device.status} />
        <span>{platformLabel(info.platform)}</span>
      </span>
      {!info.self && info.link !== null && info.link !== "local" && <span>{LINK_LABELS[info.link]}</span>}
      {!info.self && <StatusText status={device.status} lastOnlineAt={device.lastOnlineAt} online />}
    </span>
  );
}

function DeviceRow({ device, onChanged, rename }: { device: DeviceView; onChanged: () => void; rename: ComputerRenameApi }) {
  const [confirming, setConfirming] = useState(false);
  const { busy, error, remove } = useDeviceRemove(device, onChanged);
  const { info } = device;
  if (rename.rename?.deviceKey === device.key) {
    return (
      <div data-testid="device-row">
        <RenameRow
          device={device}
          draft={{ name: rename.rename.name, setName: rename.setName }}
          onDone={(changed) => {
            rename.finish();
            if (changed) onChanged();
          }}
        />
      </div>
    );
  }
  return (
    <div data-testid="device-row">
      <SettingsRow
        label={info.name}
        badge={info.self ? <span className="tool-badge type-pill shrink-0 px-2 py-0.5">This computer</span> : undefined}
        icon={<PlatformIcon platform={info.platform} size="inherit" />}
        detail={<DeviceMeta device={device} />}
        error={error}
      >
        {() => (
          <span className="info-actions shrink-0">
            {confirming ? (
              <>
                <InfoAction
                  danger
                  disabled={busy}
                  onClick={() =>
                    void remove().then((ok) => {
                      if (!ok) setConfirming(false);
                    })
                  }
                >
                  {busy && <BusyIcon className="size-3.5" aria-hidden="true" />}
                  Remove
                </InfoAction>
                <InfoAction disabled={busy} onClick={() => setConfirming(false)}>
                  Cancel
                </InfoAction>
              </>
            ) : (
              <>
                <InfoAction aria-label={`Rename ${info.name}`} onClick={() => rename.start(device.key, info.name)}>
                  Rename…
                </InfoAction>
                {!info.self && (
                  <InfoAction danger aria-label={`Remove ${info.name}`} onClick={() => setConfirming(true)}>
                    Remove…
                  </InfoAction>
                )}
              </>
            )}
          </span>
        )}
      </SettingsRow>
    </div>
  );
}

export function ComputersSection({ devices, onChanged, account, rename }: DeviceSettings & { account: ReactNode; rename: ComputerRenameApi }) {
  const ordered = [...devices.filter((d) => d.info.self), ...devices.filter((d) => !d.info.self)];
  return (
    <>
      {account}
      <SettingsGroup title="Your computers">
        {ordered.map((device) => (
          <DeviceRow key={device.key} device={device} onChanged={onChanged} rename={rename} />
        ))}
      </SettingsGroup>
    </>
  );
}
