import { Blocks, Cable, MessageSquare, Monitor, Server, Settings, Shield, X, type Icon } from "../ui/icons.ts";
import { useEffect, useRef, type ReactNode } from "react";
import type { SettingsDialogSection } from "../workbench-nav.ts";
import type { ComputerRenameApi } from "../settings-drafts.ts";
import type { NotifySettings } from "../notify.ts";
import { cn } from "../lib/utils.ts";
import { LOCAL_DEVICE } from "../devices.ts";
import { useCachedResourcesSummary } from "../resources-model.ts";
import { useMediaQuery } from "../useMediaQuery.ts";
import type { DeviceSettings } from "../settings-model.ts";
import { Button } from "../ui/button.tsx";
import { Dialog, DialogClose, DialogContent } from "../ui/dialog.tsx";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../ui/tabs.tsx";
import { BrowserSessionsSettings } from "./BrowserSessions.tsx";
import { ComputersSection } from "./DeviceSettings.tsx";
import { GeneralSettings } from "./GeneralSettings.tsx";
import { SETTINGS_CLOSE, SettingsPageHeader } from "./SettingsList.tsx";

export type { DeviceSettings };

export type SettingsBodies = Record<"channels" | "capabilities" | "resources" | "account" | "providers", ReactNode>;

const SECTIONS: readonly { id: SettingsDialogSection; label: string; icon: Icon }[] = [
  { id: "general", label: "General", icon: Settings },
  { id: "providers", label: "Providers", icon: Blocks },
  { id: "channels", label: "Channels", icon: MessageSquare },
  { id: "capabilities", label: "Capabilities", icon: Cable },
  { id: "resources", label: "Resources", icon: Server },
  { id: "computers", label: "Computers", icon: Monitor },
  { id: "security", label: "Security & Access", icon: Shield },
];

export function SettingsDialog({
  open,
  onOpenChange,
  onSectionChange,
  notify,
  devices = null,
  section,
  bodies,
  rename,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSectionChange?: (section: SettingsDialogSection) => void;
  notify: NotifySettings;
  devices?: DeviceSettings | null;
  section?: SettingsDialogSection;
  bodies: SettingsBodies;
  rename: ComputerRenameApi;
}) {
  const sections = SECTIONS.filter((s) => s.id !== "computers" || devices !== null);
  const effectiveSection = section ?? (devices === null ? "general" : "computers");
  const resourcesSummary = useCachedResourcesSummary(LOCAL_DEVICE);
  const vertical = useMediaQuery("(min-width: 720px)");
  const pressedTabRef = useRef<{ id: SettingsDialogSection; wasActive: boolean; el: HTMLElement } | null>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!open) {
      pressedTabRef.current = null;
      return;
    }
    const clear = () => {
      pressedTabRef.current = null;
    };
    const onMouseUp = (event: MouseEvent) => {
      const pressed = pressedTabRef.current;
      if (pressed !== null && !(event.target instanceof Node && pressed.el.contains(event.target))) {
        pressedTabRef.current = null;
      }
    };
    window.addEventListener("blur", clear);
    document.addEventListener("pointercancel", clear);
    document.addEventListener("mouseup", onMouseUp);
    return () => {
      window.removeEventListener("blur", clear);
      document.removeEventListener("pointercancel", clear);
      document.removeEventListener("mouseup", onMouseUp);
    };
  }, [open]);

  const content: Record<SettingsDialogSection, ReactNode> = {
    general: <GeneralSettings notify={notify} />,
    providers: bodies.providers,
    channels: bodies.channels,
    capabilities: bodies.capabilities,
    resources: bodies.resources,
    computers: devices && <ComputersSection {...devices} account={bodies.account} rename={rename} />,
    security: <BrowserSessionsSettings />,
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        title="Settings"
        workspace="settings"
        onOpenAutoFocus={() => {
          returnFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          const previous = returnFocusRef.current;
          returnFocusRef.current = null;
          if (previous?.isConnected && previous !== document.body) previous.focus({ preventScroll: true });
          if (document.activeElement === document.body) {
            document.querySelector<HTMLElement>("[data-settings-trigger]")?.focus({ preventScroll: true });
          }
          if (document.activeElement === document.body) {
            document.querySelector<HTMLElement>('[aria-label="Show project list"]')?.focus({ preventScroll: true });
          }
        }}
        onEscapeKeyDown={(event) => {
          const esc = new CustomEvent("settings-escape", { cancelable: true });
          if (!document.dispatchEvent(esc)) event.preventDefault();
        }}
        onPointerDownOutside={(event) => {
          // A surface is hosted outside the dialog's React tree, but its outlet is inside the dialog.
          const target = event.detail.originalEvent.target;
          if (target instanceof Element && target.closest('.settings-window-strip, [data-slot="dialog-content"][data-page], [data-slot="popover-content"], [data-slot="select-content"]')) event.preventDefault();
        }}
      >
        <div aria-hidden="true" data-window-drag className="settings-window-spacer window-controls-space shrink-0" />
        <Tabs
          value={effectiveSection}
          onValueChange={(val) => onSectionChange?.(val as SettingsDialogSection)}
          orientation={vertical ? "vertical" : "horizontal"}
          className="shell-group flex min-h-0 flex-1 flex-col min-[720px]:flex-row"
        >
          <div className="settings-categories flex shrink-0 flex-col min-[720px]:w-45">
            <div aria-hidden="true" data-window-drag className="settings-category-header flex shrink-0 items-center px-4 max-[719px]:hidden">
              Settings
            </div>
            <TabsList
              aria-label="Settings categories"
              className="settings-category-list flex min-w-0 overflow-x-auto px-2 min-[720px]:flex-col min-[720px]:gap-y-1 min-[720px]:overflow-x-visible min-[720px]:p-2"
            >
              {sections.map(({ id, label, icon: Icon }) => (
                <TabsTrigger
                  key={id}
                  value={id}
                  onMouseDownCapture={(event) => {
                    pressedTabRef.current = { id, wasActive: effectiveSection === id, el: event.currentTarget };
                  }}
                  onPointerCancel={() => {
                    pressedTabRef.current = null;
                  }}
                  onKeyDown={() => {
                    pressedTabRef.current = null;
                  }}
                  onClick={() => {
                    const pressed = pressedTabRef.current;
                    pressedTabRef.current = null;
                    const wasActive = pressed !== null && pressed.id === id ? pressed.wasActive : effectiveSection === id;
                    if (id === "providers" && wasActive) {
                      document.dispatchEvent(new CustomEvent("settings-providers-reset"));
                    }
                  }}
                  className="settings-cat relative flex shrink-0 cursor-pointer items-center gap-2 rounded-panel px-2 type-row whitespace-nowrap text-list-ink transition-colors motion-reduce:transition-none focus-visible:outline-2 focus-visible:outline-border-focus focus-visible:outline-offset-[-2px] max-[719px]:rounded-xs"
                >
                  <Icon className="size-4 shrink-0 text-list-ink-soft max-[719px]:hidden" aria-hidden="true" />
                  <span className="trim-cap">{label}</span>
                  {id === "resources" && resourcesSummary.attention && (
                    <span
                      data-testid="resources-tab-attention"
                      aria-hidden="true"
                      className={cn(
                        "ml-auto size-2 shrink-0 rounded-full bg-rail-danger",
                        effectiveSection === "resources" && "min-[720px]:bg-danger",
                      )}
                    />
                  )}
                </TabsTrigger>
              ))}
            </TabsList>
          </div>
          {sections.map(({ id, label }) => (
            <TabsContent key={id} value={id} tabIndex={-1} className="settings-sheet settings-ui shell-sheet shell-sheet-joined relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden outline-none max-[719px]:rounded-none">
              {id === "providers" ? (
                content[id]
              ) : (
                <>
                  <SettingsPageHeader
                    title={label}
                    close={
                      <DialogClose asChild>
                        <Button variant="ghost" size="icon" data-no-drag className={SETTINGS_CLOSE} aria-label="Close">
                          <X aria-hidden="true" />
                        </Button>
                      </DialogClose>
                    }
                  />
                  <div className={cn("settings-scroll min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-y-contain", id !== "resources" && "dialog-body-fade")}>
                    <div className="settings-col">
                      <div className="info-list grid grid-cols-1 content-start">{content[id]}</div>
                    </div>
                  </div>
                </>
              )}
            </TabsContent>
          ))}
        </Tabs>
      </DialogContent>
    </Dialog>
  );
}
