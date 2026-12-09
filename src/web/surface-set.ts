import type { SettingsSection } from "./route.ts";
import type { SettingsSurface } from "./shell-surfaces.tsx";
import type { WorkbenchNav } from "./workbench-nav.ts";
import { dialogTabOf } from "./workbench-nav.ts";

interface SurfaceSet {
  router: boolean;
  conversation: string | null;
  panel: string | null;
  worker: string | null;
}

interface SurfaceSetInput {
  nav: WorkbenchNav;
  conversationKey: string | null;
  panelKey: string | null;
  workerKey: string | null;
}

const SETTINGS_BODIES: Partial<Record<NonNullable<ReturnType<typeof dialogTabOf>>, readonly SettingsSurface[]>> = {
  channels: ["channels"],
  capabilities: ["capabilities"],
  resources: ["resources"],
  computers: ["account"],
};

const NO_SETTINGS: readonly SettingsSurface[] = [];

export function surfaceSetOf({ nav, conversationKey, panelKey, workerKey }: SurfaceSetInput): SurfaceSet {
  return {
    router: nav.page === null || nav.page.view === "router",
    conversation: conversationKey,
    panel: panelKey,
    worker: workerKey,
  };
}

/** Providers mounts on its own because its sign-in flows outlive a switch to Vendor sync. */
export function settingsSurfacesOf(section: SettingsSection | undefined, managed: boolean): readonly SettingsSurface[] {
  const tab = dialogTabOf(section, managed) ?? (managed ? "computers" : "general");
  return SETTINGS_BODIES[tab] ?? NO_SETTINGS;
}
