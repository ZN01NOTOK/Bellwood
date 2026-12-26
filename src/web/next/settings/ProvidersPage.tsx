import { useImperativeHandle, useLayoutEffect, useRef, useState } from "react";
import type { RefObject } from "react";
import type { AgentVendor } from "../../../shared/index.ts";
import type { DeviceKey } from "../../devices.ts";
import { errorLine } from "../../format.ts";
import { useOwnedAuthCancellation } from "../../provider-sign-in.ts";
import { useDeviceRead } from "../../read-view.ts";
import type { SettingsComputer } from "../../settings-device-target.ts";
import { useProviderSheet } from "../../settings-drafts.ts";
import { useProvidersSetting } from "../../settings-model.ts";
import { SettingsRefresh } from "./SettingsRefresh.tsx";
import { computerIssue } from "./computer-issue.ts";
import { TargetPanel } from "../../ui/panel.tsx";
import { Strip } from "../../ui/strip.tsx";
import { ProviderAccount } from "./ProviderAccount.tsx";
import { ProviderList } from "./ProviderList.tsx";
import { ProviderSignIn } from "./ProviderSignIn.tsx";

export function ProvidersPage({ device, computers, onClose, escape }: {
  device: DeviceKey;
  computers: readonly SettingsComputer[];
  onClose: () => void;
  escape: RefObject<(() => void) | null>;
}) {
  const model = useProvidersSetting({ devices: computers, defaultDeviceKey: device, hold: true });
  const { deviceKey, status, refreshing } = model;
  const { writable } = useDeviceRead(deviceKey);
  const { sheet, close, open, getCurrent, setMode } = useProviderSheet();
  const previous = useRef(sheet);
  useLayoutEffect(() => { previous.current = sheet; }, [sheet]);
  const restoreFocus = (vendor: AgentVendor, button: HTMLButtonElement) => {
    const from = previous.current;
    if (sheet || from?.deviceKey !== deviceKey || from.vendor !== vendor) return;
    const active = document.activeElement;
    if (active === document.body || active === button.closest('[role="dialog"]')) button.focus();
  };
  const item = sheet?.deviceKey === deviceKey ? status?.providers.find(p => p.vendor === sheet.vendor) : undefined;
  const cancel = useOwnedAuthCancellation(sheet?.mode === "signin", item, deviceKey, model.cleanupAuth);
  const [failure, setFailure] = useState<{ key: DeviceKey; text: string } | null>(null);
  const [hidden, setHidden] = useState("");
  const refresh = () => {
    setHidden("");
    void model.refresh(error => setFailure(error ? { key: deviceKey, text: errorLine(error) } : null));
  };
  const back = () => {
    if (!sheet || getCurrent() !== sheet) return;
    cancel();
    if (sheet.mode === "signin" && sheet.returnToAccount) setMode("account", false, sheet);
    else close(sheet);
  };
  useLayoutEffect(() => () => { close(); cancel(); }, [cancel, close]);
  useLayoutEffect(() => {
    if (sheet && (sheet.deviceKey !== deviceKey || (status && !item))) close(sheet);
  });
  useImperativeHandle<(() => void) | null, (() => void) | null>(escape, () => (sheet && item ? back : null));
  const failed = status?.providers.find(p => p.job?.phase === "failed" && (!item || p === item));
  const update = failed?.job?.kind === "update";
  const unknown = status ? undefined : model.loading && writable ? "loading" : "failed";
  const message = computerIssue(writable) ?? (unknown === "loading" ? null : failure?.key === deviceKey ? failure.text :
    model.loadError ? errorLine(model.loadError) : unknown ? "Couldn’t load providers" : null);
  const retry = message ? refresh : failed && (update ? failed.canUpdate : failed.canInstall)
    ? () => void (update ? model.update(failed.vendor) : model.install(failed.vendor)) : null;
  const notice = message ?? (failed ? `Couldn’t ${update ? "update" : "install"} ${failed.label}` : "");
  const noticeId = JSON.stringify([deviceKey, notice, failed?.job?.jobId]);
  const detail = sheet && item;
  const title = detail ? sheet.mode === "signin" ? `Sign in to ${item.label}` : item.label : "Providers";
  return (
    <TargetPanel key={sheet?.id ?? deviceKey} place="settings" title={title} onClose={onClose}
      {...(detail ? { onBack: back } : {})}
      actions={!detail && <SettingsRefresh busy={refreshing} disabled={!writable} refresh={refresh} />}
      strip={notice && hidden !== noticeId && (
        <Strip place="settings" id={noticeId} {...(status ? { onDismiss: () => setHidden(noticeId) } : {})}
          {...(retry && writable ? { action: { label: "Try again", onClick: retry, off: !!model.busyKey, busy: model.busyKey === (message || !failed ? "refresh" : `${update ? "update" : "install"}:${failed.vendor}`) } } : {})}>{notice}</Strip>
      )}>
      {detail ? sheet.mode === "signin" ? (
        <ProviderSignIn item={item} model={model} returnToAccount={sheet.returnToAccount} off={!writable}
          isActive={() => getCurrent() === sheet} onDone={() => sheet.returnToAccount ? setMode("account", false, sheet) : close(sheet)} />
      ) : (
        <ProviderAccount item={item} model={model} off={!writable} onSwitch={() => setMode("signin", true, sheet)} onDone={() => close(sheet)} />
      ) : (
        <ProviderList computers={computers} model={model} unknown={unknown} off={!writable} restoreFocus={restoreFocus}
          onOpen={(vendor, signin) => open(signin ? { vendor, deviceKey, mode: "signin", returnToAccount: false } : { vendor, deviceKey, mode: "account" })} />
      )}
    </TargetPanel>
  );
}
