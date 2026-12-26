import { UI_THEME_LABELS, UI_THEMES, type UiTheme } from "../../shared/ui-tokens.ts";
import { useDesktopStart } from "../desktop-start.ts";
import { useDesktopSwitch } from "../desktop-switch.ts";
import type { NotifySettings } from "../notify.ts";
import { NOTIFY_BLOCKED, isNotifyBlocked, useUiScaleSetting } from "../settings-model.ts";
import { UI_SCALE_ROOT_PX, type UiScale } from "../ui-scale.ts";
import { saveUiTheme, useUiTheme } from "../ui-theme.ts";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select.tsx";
import { Switch } from "../ui/switch.tsx";
import { SettingsGroup, SettingsRow } from "./SettingsList.tsx";
import { AboutSettings } from "./UpdateSettings.tsx";

function PreferenceChoice<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: readonly { value: T; label: string; title?: string }[];
  onChange: (value: T) => void;
}) {
  return (
    <SettingsGroup label={label} bare>
      <div className="settings-preference">
        <span className="type-control text-foreground">{label}</span>
        <Select value={value} onValueChange={(next) => onChange(next as T)}>
          <SelectTrigger aria-label={label} variant="plain" className="settings-value-trigger">
            <SelectValue />
          </SelectTrigger>
          <SelectContent align="end" className="settings-value-menu">
            {options.map((option) => (
              <SelectItem key={option.value} value={option.value} title={option.title} className="settings-value-option">
                {option.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
    </SettingsGroup>
  );
}

function NewDesktopSwitch() {
  const { problem, switchTo } = useDesktopSwitch();
  return (
    <SettingsGroup label="Desktop">
      <SettingsRow label="New desktop" error={problem}>
        {(id) => <Switch id={id} variant="settings" checked={false} onCheckedChange={() => switchTo("new")} />}
      </SettingsRow>
    </SettingsGroup>
  );
}

const themeOptions = UI_THEMES.map((value) => ({ label: UI_THEME_LABELS[value], value }));

export function GeneralSettings({ notify }: { notify: NotifySettings }) {
  const { scale, options, setScale } = useUiScaleSetting();
  const theme = useUiTheme();
  const offered = useDesktopStart((start) => start.offered);
  return (
    <div className="settings-general">
      <PreferenceChoice<UiScale> label="Interface scale" value={scale} onChange={setScale}
        options={options.map((option) => ({ ...option, title: `${UI_SCALE_ROOT_PX[option.value]} px` }))} />
      <PreferenceChoice<UiTheme> label="Theme" value={theme} options={themeOptions} onChange={saveUiTheme} />
      <SettingsGroup label="Notifications">
        <SettingsRow label="Notify me when it's my turn" detail={NOTIFY_BLOCKED[notify.permission]}>
          {(id) => (
            <Switch
              id={id}
              variant="settings"
              aria-label="Notifications"
              checked={notify.enabled}
              disabled={isNotifyBlocked(notify)}
              onCheckedChange={(on) => void notify.setEnabled(on)}
            />
          )}
        </SettingsRow>
      </SettingsGroup>
      {import.meta.env.MODE === "desktop-progress" && offered && <NewDesktopSwitch />}
      <AboutSettings />
    </div>
  );
}
