import * as RadioGroup from "@radix-ui/react-radio-group";
import { UI_THEME_LABELS, UI_THEMES, type UiTheme } from "../../shared/ui-tokens.ts";
import type { NotifySettings } from "../notify.ts";
import { NOTIFY_BLOCKED, isNotifyBlocked, useUiScaleSetting } from "../settings-model.ts";
import { UI_SCALE_ROOT_PX, type UiScale } from "../ui-scale.ts";
import { saveUiTheme, useUiTheme } from "../ui-theme.ts";
import { Switch } from "../ui/switch.tsx";
import { RadioMark } from "./ChoiceRows.tsx";
import { SettingsGroup, SettingsRow } from "./SettingsList.tsx";
import { AboutSettings } from "./UpdateSettings.tsx";

const SCALE_SAMPLE_PER_ROOT_PX = 1.75;

function ScaleTiles() {
  const { scale, options, setScale } = useUiScaleSetting();
  return (
    <SettingsGroup title="Interface scale" bare>
      <RadioGroup.Root aria-label="Interface scale" value={scale} onValueChange={(next) => setScale(next as UiScale)} className="settings-grid" data-cols="4">
        {options.map((o) => (
          <RadioGroup.Item key={o.value} value={o.value} className="settings-tile">
            {/* Absolute px so each sample shows its own scale, whichever scale the page is at now. */}
            <span aria-hidden="true" className="settings-tile-preview" style={{ fontSize: UI_SCALE_ROOT_PX[o.value] * SCALE_SAMPLE_PER_ROOT_PX }}>
              Aa
            </span>
            <span className="flex items-center gap-3 px-4 py-3">
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="settings-name truncate">{o.label}</span>
                <span className="settings-meta tabular-nums">{UI_SCALE_ROOT_PX[o.value]} px</span>
              </span>
              <RadioMark checked={o.value === scale} />
            </span>
          </RadioGroup.Item>
        ))}
      </RadioGroup.Root>
    </SettingsGroup>
  );
}

function ThemeTiles() {
  const theme = useUiTheme();
  return (
    <SettingsGroup title="Theme" bare>
      <RadioGroup.Root aria-label="Theme" value={theme} onValueChange={(next) => saveUiTheme(next as UiTheme)} className="settings-grid" data-cols="3">
        {UI_THEMES.map((value) => (
          <RadioGroup.Item key={value} value={value} className="settings-tile">
            <span className="flex items-center justify-between gap-3 px-4 py-3">
              <span className="settings-name truncate" title={UI_THEME_LABELS[value]}>{UI_THEME_LABELS[value]}</span>
              <RadioMark checked={value === theme} />
            </span>
          </RadioGroup.Item>
        ))}
      </RadioGroup.Root>
    </SettingsGroup>
  );
}

export function GeneralSettings({ notify }: { notify: NotifySettings }) {
  return (
    <>
      <ScaleTiles />
      <ThemeTiles />
      <SettingsGroup title="Notifications">
        <SettingsRow label="Notify me when it's my turn" detail={NOTIFY_BLOCKED[notify.permission]}>
          {(id) => (
            <Switch
              id={id}
              aria-label="Notifications"
              checked={notify.enabled}
              disabled={isNotifyBlocked(notify)}
              onCheckedChange={(on) => void notify.setEnabled(on)}
            />
          )}
        </SettingsRow>
      </SettingsGroup>
      <AboutSettings />
    </>
  );
}
