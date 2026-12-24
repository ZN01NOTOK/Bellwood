import { TargetSettingsRow } from "../../components/SettingsList.tsx";
import type { DeviceKey } from "../../devices.ts";
import { LOCAL_DEVICE } from "../../devices.ts";
import type { SettingsDeviceTarget } from "../../settings-device-target.ts";
import { TargetSelect } from "../../ui/select.tsx";

export function ComputerSelect({ target }: { target: Omit<SettingsDeviceTarget, "client"> }) {
  const { selectableComputers, deviceKey, selectDevice, device } = target;
  const options = selectableComputers.map(d => ({ value: d.key, label: d.info.name || "This computer", disabled: d.status !== "online" }));
  if (!options.length && deviceKey !== LOCAL_DEVICE) options.push({ value: LOCAL_DEVICE, label: "This computer", disabled: false });
  if (device && !options.some(o => o.value === deviceKey)) options.push({ value: deviceKey, label: device.info.name, disabled: device.status !== "online" });
  return (
    <TargetSettingsRow label="Computer" value={options.length < 2 ? device?.info.name ?? "This computer" : undefined}
      control={options.length > 1 && <TargetSelect label="Computer" options={options} value={deviceKey} onValueChange={key => selectDevice(key as DeviceKey)} />} />
  );
}
