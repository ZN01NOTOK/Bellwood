import { useRef, useState } from "react";
import type { UiTheme } from "../../../shared/ui-tokens.ts";
import { UI_THEME_LABELS, UI_THEMES } from "../../../shared/ui-tokens.ts";
import { TargetSettingsRow } from "../../components/SettingsList.tsx";
import type { NotifySettings } from "../../notify.ts";
import { useUiScaleSetting } from "../../settings-model.ts";
import { TargetButton, TargetIconButton } from "../../ui/button.tsx";
import { Loader } from "../../ui/loader.tsx";
import { TargetPanel } from "../../ui/panel.tsx";
import { TargetSelect } from "../../ui/select.tsx";
import { Strip } from "../../ui/strip.tsx";
import { TargetSwitch } from "../../ui/switch.tsx";
import { RefreshCw } from "../../ui/target-icons.ts";
import type { UiScale } from "../../ui-scale.ts";
import { saveUiTheme, useUiTheme } from "../../ui-theme.ts";
import { INSTALLER_PLATFORM_LABELS } from "../../update-model.ts";
import { useKeptFocus, useVersionCheck } from "./version-check.ts";

const THEMES = UI_THEMES.map((value) => ({ value, label: UI_THEME_LABELS[value] }));
const NOTIFY = "Notify me when it’s my turn";
const NOTIFY_UNAVAILABLE: Partial<Record<NotifySettings["permission"], string>> = {
  denied: "Blocked by the browser",
  unsupported: "Not supported by this browser",
  install: "Add to Home Screen first",
};

const openOutside = (url: string) => window.open(url, "_blank", "noopener,noreferrer");

export function GeneralPage({ notify, onClose }: { notify: NotifySettings; onClose: () => void }) {
  const { scale, options, setScale } = useUiScaleSetting();
  const theme = useUiTheme();
  const { version, fromSource, offer, checking, upToDate, failure, check, dismiss } = useVersionCheck();
  const [isOfferOpen, setOfferOpen] = useState(false);
  const versionControl = useRef<HTMLButtonElement>(null);
  useKeptFocus(versionControl, `${failure !== null} ${offer !== null}`);

  const blocked = NOTIFY_UNAVAILABLE[notify.permission];
  const news = upToDate ? "Up to date" : offer && !checking ? `Version ${offer.latestVersion} is available` : "";
  const platform = offer && offer.platformTarget !== "other" ? INSTALLER_PLATFORM_LABELS[offer.platformTarget] : undefined;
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
          label="Version"
          value={fromSource ? "From source" : offer || checking ? undefined : upToDate ? "Up to date" : version}
          control={fromSource ? null : offer ? (
            <TargetButton ref={versionControl} aria-expanded={isOfferOpen} onClick={() => setOfferOpen(!isOfferOpen)}>Update to {offer.latestVersion}</TargetButton>
          ) : (
            <TargetIconButton ref={versionControl} quiet aria-label="Check for updates" aria-busy={checking} aria-disabled={checking} onClick={check}>
              {checking ? <Loader size="button" /> : <RefreshCw />}
            </TargetIconButton>
          )}
        />
        {offer && isOfferOpen && (
          <>
            {offer.installer && <TargetSettingsRow acts label="Download" value={platform} onOpen={() => openOutside(offer.installer!.downloadUrl)} />}
            {offer.installer && <TargetSettingsRow acts label="SHA-256" onOpen={() => openOutside(offer.installer!.sha256Url)} />}
            <TargetSettingsRow acts label="Release notes" onOpen={() => openOutside(offer.releaseUrl)} />
          </>
        )}
      </div>
      <span className="sr-only" aria-live="polite">{news}</span>
    </TargetPanel>
  );
}
