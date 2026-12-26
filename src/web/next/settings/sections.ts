import type { SettingsDialogSection } from "../../workbench-nav.ts";

export const SECTION_LABELS = {
  general: "General",
  providers: "Providers",
  channels: "Channels",
  capabilities: "Capabilities",
  resources: "Resources",
  computers: "Computers",
  security: "Security & Access",
} as const satisfies Record<SettingsDialogSection, string>;

const SECTIONS = Object.keys(SECTION_LABELS) as SettingsDialogSection[];

/** Computers needs account linking, which this computer may not serve. */
export function sectionsOf(managed: boolean): readonly SettingsDialogSection[] {
  return managed ? SECTIONS : SECTIONS.filter((id) => id !== "computers");
}
