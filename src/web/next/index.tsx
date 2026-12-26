import { useCallback, useLayoutEffect } from "react";
import { ChatHost } from "../chat-host.tsx";
import { localClient } from "../client.ts";
import type { ShellContent, ShellModel } from "../components/WorkPanelShell.tsx";
import { useDesktopSwitch, useLongWait } from "../desktop-switch.ts";
import { useNativeWindowMinSizeSync } from "../desktop-window-bridge.ts";
import { DeviceScope, FleetLooks } from "../device-scope.tsx";
import { useComputersDrafts } from "../settings-drafts.ts";
import type { ShellGate } from "../shell-gate.ts";
import { nativeWindowMinSizePx, useDesktopShellFloor } from "../shell-layout.ts";
import { TargetButton } from "../ui/button.tsx";
import { Confirm } from "../ui/confirm.tsx";
import { Empty, LoadFailed } from "../ui/empty.tsx";
import { Loader } from "../ui/loader.tsx";
import { Toast, ToastPlace } from "../ui/toast.tsx";
import { useUnsavedGuard } from "../unsaved-guard.tsx";
import type { DiscardQuestion } from "../unsaved-guard.tsx";
import { dialogTabOf, sectionForDialogTab } from "../workbench-nav.ts";
import { chatPlaceOf } from "./chat-place.ts";
import { desktopViews } from "./views.tsx";
import type { DesktopViews } from "./views.tsx";

export function DesktopDiscard({ open, onKeep, onDiscard }: DiscardQuestion) {
  return <Confirm id="unsaved" open={open} verb="Discard" out="Keep editing" onConfirm={onDiscard} onClose={onKeep}>Discard your changes?</Confirm>;
}

/** What the new desktop shows before there is a workbench to show. Settings cannot open here, so the way back stands under it. */
export function DesktopGate({ gate }: { gate: ShellGate }) {
  const { problem, switchTo, dismiss } = useDesktopSwitch();
  const isLoading = gate.kind === "loading";
  const isLong = useLongWait(isLoading);
  return (
    <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
      <main className="min-h-0 flex-1">
        {isLoading && <Loader size="page" />}
        {gate.kind === "signed-out" && <Empty>Not signed in{gate.lines.map((line) => <p key={line}>{line}</p>)}</Empty>}
        {gate.kind === "failed" && <LoadFailed onRetry={gate.retry}><span title={gate.tip}>{gate.text}</span>{gate.hint && <p>{gate.hint}</p>}</LoadFailed>}
      </main>
      {(!isLoading || isLong) && (
        <footer className="flex shrink-0 justify-center p-6">
          <TargetButton onClick={() => switchTo("legacy")}>Back to current desktop</TargetButton>
        </footer>
      )}
      {problem !== null && (
        <ToastPlace>
          <Toast id={problem} kind="error" onDismiss={dismiss}>{problem}</Toast>
        </ToastPlace>
      )}
    </div>
  );
}

/** Every way out of Settings, Back in the browser included, asks first about what is typed there. */
function useSettingsClose({ closeSettings, holdSettings }: ShellModel["navigation"], isUnsaved: boolean): () => void {
  const { register, guard } = useUnsavedGuard();
  const close = useCallback(() => {
    if (!isUnsaved) return closeSettings();
    // Only this way out asks about it, so the main window keeps its own questions.
    const release = register(() => true);
    guard(closeSettings);
    release();
  }, [isUnsaved, closeSettings, register, guard]);
  useLayoutEffect(() => {
    if (!isUnsaved) return;
    holdSettings(close);
    return () => holdSettings(null);
  }, [isUnsaved, close, holdSettings]);
  return close;
}

/** The one tree of the new desktop. The main window stays mounted under Settings. */
export function DesktopHost({ model, content, views = desktopViews }: { model: ShellModel; content: ShellContent; views?: DesktopViews }) {
  const { navigation, local } = model;
  const { settings } = navigation.nav;
  const open = settings !== null;
  const managed = content.deviceSettings !== null;
  const { rename, relayDraft, isUnsaved } = useComputersDrafts(open ? content.deviceSettings : null);
  const closeSettings = useSettingsClose(navigation, isUnsaved);
  const { remPx } = useDesktopShellFloor("chat-panel");
  useNativeWindowMinSizeSync(nativeWindowMinSizePx(remPx));

  return (
    <ChatHost content={content} streams={model.hub.streams} hub={model.hub} computer={model.current.info.name}>
      <main className="flex min-h-0 min-w-0 flex-1 flex-col">
        {views.workbench({ model, content, place: chatPlaceOf(model, content) })}
      </main>
      <DeviceScope client={localClient} server={local.state.server}>
        <FleetLooks lookOf={content.routerView.lookOf}>
          {views.settings({
            open,
            section: dialogTabOf(settings?.section, managed),
            onSectionChange: (next) => navigation.showSettingsSection(sectionForDialogTab(next, settings?.section, managed)),
            onClose: closeSettings,
            notify: content.reminders.notify,
            devices: content.deviceSettings,
            rename,
            relayDraft,
            device: content.settingsDevice,
            capabilityScope: content.settingsCapabilityScope,
            currentProject: content.active?.pm ? { device: model.current.key, pmId: content.active.pm.id } : null,
            computers: content.settingsComputers,
            computerPms: content.computerPms,
            localServer: local.state.server,
            routerHost: content.routerHost,
            clientForDevice: content.clientForDevice,
          })}
        </FleetLooks>
      </DeviceScope>
    </ChatHost>
  );
}
