import { useRef } from "react";
import type { UiTheme } from "../../../shared/ui-tokens.ts";
import { UI_THEME_LABELS, UI_THEMES } from "../../../shared/ui-tokens.ts";
import { TargetSettingsRow } from "../../components/SettingsList.tsx";
import { useDesktopSwitch } from "../../desktop-switch.ts";
import type { NotifySettings } from "../../notify.ts";
import { NOTIFY_BLOCKED, useUiScaleSetting } from "../../settings-model.ts";
import { TargetButton, TargetIconButton } from "../../ui/button.tsx";
import { Loader } from "../../ui/loader.tsx";
import { TargetPanel } from "../../ui/panel.tsx";
import { TargetSelect } from "../../ui/select.tsx";
import { Strip } from "../../ui/strip.tsx";
import { TargetSwitch } from "../../ui/switch.tsx";
import { RefreshCw } from "../../ui/target-icons.ts";
import type { UiScale } from "../../ui-scale.ts";
import { saveUiTheme, useUiTheme } from "../../ui-theme.ts";
import { dismissUpdate, useDismissedUpdate } from "../../update-model.ts";
import type { VersionCheck } from "./version-check.ts";
import { useKeptFocus } from "./version-check.ts";

const THEMES = UI_THEMES.map((value) => ({ value, label: UI_THEME_LABELS[value] }));
const NOTIFY = "Notify me when it’s my turn";
const DESKTOP = "New desktop";

export function GeneralPage({ notify, versionCheck, onClose }: { notify: NotifySettings; versionCheck: VersionCheck; onClose: () => void }) {
  const { scale, options, setScale } = useUiScaleSetting();
  const theme = useUiTheme();
  const { problem, switchTo } = useDesktopSwitch();
  const { version, fromSource, offer, checking, upToDate, failure, check, dismiss } = versionCheck;
  const dismissed = useDismissedUpdate();
  const visit = (url: string) => window.open(url, "_blank", "noopener,noreferrer");
  const versionControl = useRef<HTMLButtonElement>(null);
  const installer = offer?.installer;
  const versionAct = offer ? "update" : fromSource || checking || upToDate ? null : "check";
  useKeptFocus(versionControl, `${failure !== null} ${versionAct}`);

  const blocked = notify.permission === "denied" ? "Blocked by the browser" : NOTIFY_BLOCKED[notify.permission];
  const news = upToDate ? "Up to date" : offer && !checking ? `Version ${offer.latestVersion} is available` : "";
  return (
    <TargetPanel
      place="settings"
      title="General"
      onClose={onClose}
      strip={failure && (
        <Strip id={failure.id} place="settings" action={{ label: "Try again", onClick: check, busy: failure.retrying }} onDismiss={dismiss}>
          Couldn’t check for updates
        </Strip>
      )}
    >
      <div>
        <TargetSettingsRow
          label="Interface scale"
          control={<TargetSelect label="Interface scale" value={scale} options={options} onValueChange={(next) => setScale(next as UiScale)} />}
        />
        <TargetSettingsRow
          label="Theme"
          control={<TargetSelect label="Theme" value={theme} options={THEMES} onValueChange={(next) => saveUiTheme(next as UiTheme)} />}
        />
        <TargetSettingsRow
          label={NOTIFY}
          value={blocked}
          control={blocked === undefined ? <TargetSwitch aria-label={NOTIFY} checked={notify.enabled} onCheckedChange={(on) => void notify.setEnabled(on)} /> : null}
        />
        <TargetSettingsRow
          label={DESKTOP}
          error={problem}
          control={<TargetSwitch aria-label={DESKTOP} checked onCheckedChange={() => switchTo("legacy")} />}
        />
        <TargetSettingsRow
          label="Version"
          value={fromSource ? "From source" : offer ? undefined : checking ? <Loader /> : upToDate ? "Up to date" : version}
          control={offer ? (
            <TargetButton ref={versionControl} onClick={() => visit(installer?.downloadUrl ?? offer.releaseUrl)}>Update to {offer.latestVersion}</TargetButton>
          ) : versionAct ? (
            <TargetIconButton ref={versionControl} quiet aria-label="Check for updates" onClick={check}><RefreshCw /></TargetIconButton>
          ) : null}
        />
      </div>
      {offer && (
        <div>
          {installer && <TargetSettingsRow label="SHA-256" value={installer.fileName} onOpen={() => visit(installer.sha256Url)} />}
          <TargetSettingsRow label="Release notes" onOpen={() => visit(offer.releaseUrl)} />
          {dismissed !== offer.latestVersion && <TargetSettingsRow label="Skip this version" acts onOpen={() => dismissUpdate(offer.latestVersion)} />}
        </div>
      )}
      <span className="sr-only" aria-live="polite">{news}</span>
    </TargetPanel>
  );
}
