import { useEffect, useRef } from "react";
import type * as React from "react";
import type { DeviceView } from "../../devices.ts";
import { errorLine } from "../../format.ts";
import type { ComputerRenameApi } from "../../settings-drafts.ts";
import { useDeviceRename } from "../../settings-model.ts";
import { TargetSettingsRow } from "../../components/SettingsList.tsx";
import { TargetButton } from "../../ui/button.tsx";
import { TargetField } from "../../ui/input.tsx";

/** Takes the place of the row of a computer while its name changes. */
export function RenameLine({ device, rename, off, fieldRef, onChanged }: {
  device: DeviceView;
  rename: ComputerRenameApi;
  /** The computer cannot take a name now. What was typed stays. */
  off: boolean;
  fieldRef: React.Ref<HTMLInputElement>;
  onChanged: () => void;
}) {
  // An answer that comes after this line is gone must not close the name that is typed by then.
  const isHere = useRef(false);
  useEffect(() => {
    isHere.current = true;
    return () => { isHere.current = false; };
  }, []);
  const onSaved = () => {
    if (isHere.current) rename.finish();
    onChanged();
  };
  const { name, setName, clean, problem, busy, error, save } = useDeviceRename(device, onSaved, { name: rename.rename?.name ?? device.info.name, setName: rename.setName });
  const submit = () => {
    if (off) return;
    void save().then((result) => { if (result === "unchanged") rename.finish(); });
  };
  return (
    <TargetSettingsRow
      label={device.info.name}
      swap={{
        field: (
          <TargetField
            ref={fieldRef}
            aria-label="Computer name"
            placeholder="Name"
            value={name}
            readOnly={busy}
            error={problem ?? (error === null ? null : `Couldn’t rename ${device.info.name}: ${errorLine(error)}`)}
            onChange={(event) => setName(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.nativeEvent.isComposing) submit();
            }}
          />
        ),
        buttons: (
          <>
            <TargetButton off={busy} onClick={rename.finish}>Cancel</TargetButton>
            <TargetButton kind="main" busy={busy} off={off || clean === null} onClick={submit}>Save</TargetButton>
          </>
        ),
        onEscape: rename.finish,
      }}
    />
  );
}
