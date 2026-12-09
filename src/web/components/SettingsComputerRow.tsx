import type { DeviceKey } from "../devices.ts";
import { settingsComputerLabel, type SettingsComputer } from "../settings-device-target.ts";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select.tsx";
import { SettingsGroup, SettingsRow } from "./SettingsList.tsx";

export function SettingsComputerRow({
  computers,
  value,
  onChange,
}: {
  computers: readonly SettingsComputer[];
  value: DeviceKey;
  onChange: (key: DeviceKey) => void;
}) {
  if (computers.length < 2) return null;
  return (
    <SettingsGroup label="Computer">
      <SettingsRow label="Computer">
        {(id) => (
          <Select value={value} onValueChange={(next) => onChange(next as DeviceKey)}>
            <SelectTrigger id={id} aria-label="Computer" variant="plain">
              <SelectValue />
            </SelectTrigger>
            <SelectContent align="end">
              {computers.map((d) => (
                <SelectItem key={d.key} value={d.key}>
                  {settingsComputerLabel(d)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
      </SettingsRow>
    </SettingsGroup>
  );
}
