import { useMemo } from "react";
import { createStore } from "zustand";
import { serverInfoFor } from "../../shared/index.ts";
import { localClient } from "../client.ts";
import { DeviceScope } from "../device-scope.tsx";
import { LOCAL_DEVICE, type DeviceKey, type DeviceRead, type DeviceView } from "../devices.ts";
import { SettingsWindow } from "../next/settings/index.tsx";
import type { SettingsWindowProps } from "../next/views.tsx";
import { DeviceReadsProvider } from "../read-view.ts";
import { useComputersDrafts } from "../settings-drafts.ts";
import { useStableComputerPms, useStableSettingsComputers } from "../shell-actions.ts";

const LOCAL_SERVER = serverInfoFor("darwin");
const NO_DEVICES: readonly DeviceView[] = [];

type Props = Pick<SettingsWindowProps, "open" | "notify"> &
  Partial<Pick<SettingsWindowProps, "devices" | "section" | "onSectionChange" | "device">> & {
    onOpenChange: (open: boolean) => void;
  };

export function SettingsDialogFixture({ device = LOCAL_DEVICE, devices = null, open, notify, section, onOpenChange, onSectionChange = () => {} }: Props) {
  const { rename, relayDraft } = useComputersDrafts(open ? devices : null);
  const computers = useStableSettingsComputers(devices?.devices ?? NO_DEVICES);
  const computerPms = useStableComputerPms(devices?.devices ?? NO_DEVICES);
  const reads = useMemo(() => createStore(() => {
    const map = new Map<DeviceKey, DeviceRead>([[LOCAL_DEVICE, { status: "online", writable: true, lastOnlineAt: null }]]);
    for (const { key, status, lastOnlineAt } of devices?.devices ?? NO_DEVICES) {
      map.set(key, { status, lastOnlineAt, writable: status === "online" });
    }
    return map;
  }), [devices]);
  return (
    <DeviceReadsProvider value={reads}>
      <DeviceScope client={localClient} server={LOCAL_SERVER}>
        <SettingsWindow
          open={open}
          section={section}
          notify={notify}
          devices={devices}
          device={device}
          computers={computers}
          computerPms={computerPms}
          localServer={LOCAL_SERVER}
          relayDraft={relayDraft}
          rename={rename}
          onSectionChange={onSectionChange}
          onClose={() => onOpenChange(false)}
        />
      </DeviceScope>
    </DeviceReadsProvider>
  );
}
