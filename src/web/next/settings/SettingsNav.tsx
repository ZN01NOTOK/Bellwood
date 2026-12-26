import { LOCAL_DEVICE } from "../../devices.ts";
import { useCachedResourcesSummary } from "../../resources-model.ts";
import { useAccount } from "../../settings-model.ts";
import { Badge } from "../../ui/badge.tsx";
import { Row } from "../../ui/row.tsx";
import { Blocks, Cable, HardDrive, Hash, Monitor, Settings, Shield } from "../../ui/target-icons.ts";
import type { SettingsDialogSection } from "../../workbench-nav.ts";
import { SECTION_LABELS, sectionsOf } from "./sections.ts";

const ICONS = {
  general: Settings,
  providers: Blocks,
  channels: Hash,
  capabilities: Cable,
  resources: HardDrive,
  computers: Monitor,
  security: Shield,
} as const;

export function SettingsNav({ section, managed, onSectionChange }: {
  section: SettingsDialogSection;
  managed: boolean;
  onSectionChange: (section: SettingsDialogSection) => void;
}) {
  const { heldCount } = useCachedResourcesSummary(LOCAL_DEVICE);
  const { status } = useAccount({ enabled: managed });
  const waiting: Partial<Record<SettingsDialogSection, number>> = {
    resources: heldCount,
    computers: status?.state === "signed_in" ? status.approvals.length : 0,
  };
  return (
    <nav aria-label="Settings sections">
      {sectionsOf(managed).map((id) => {
        const label = SECTION_LABELS[id];
        const count = waiting[id] ?? 0;
        return (
          <Row
            key={id}
            rail
            name={label}
            icon={ICONS[id]}
            selected={id === section}
            aria-label={count > 0 ? `${label}, ${count} waiting for you` : label}
            end={count > 0 ? <Badge count={count} /> : null}
            onClick={() => { if (id !== section) onSectionChange(id); }}
          />
        );
      })}
    </nav>
  );
}
