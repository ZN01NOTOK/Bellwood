import { useState } from "react";
import type * as React from "react";
import { splitModelEffort } from "../../../shared/index.ts";
import type { FallbackChoice, PersonaView, Pm, Project, ProjectFolder, TriggerRecord } from "../../../shared/index.ts";
import { capabilitySections, capabilityTotals, useCapabilitiesView } from "../../capabilities-model.ts";
import { formatModelSummary } from "../../components/InfoTab.tsx";
import { ModelPicker } from "../../components/ModelPicker.tsx";
import { TargetSettingsRow } from "../../components/SettingsList.tsx";
import { useClient } from "../../device-scope.tsx";
import type { InfoPage } from "../../info-rows.ts";
import { useModelCatalog, useModelCatalogs, useRefreshModelCatalogs } from "../../models.tsx";
import { Loader } from "../../ui/loader.tsx";
import { TargetSelect } from "../../ui/select.tsx";
import { useFallback, useModelSave } from "./home-model.ts";
import { homeRows } from "./rows.ts";

/** Model and Fallback. */
const ROWS_ABOVE = 2;

export function ProfileHome({ pm, project, folders, triggers, persona, unknown, onPersona, readOnly, onOpenPage, onOpenCapabilities, onBrowseFolder, onManageProviders, defaultFallback, rowsRef }: {
  pm: Pm;
  project: Project | null;
  folders: readonly ProjectFolder[];
  triggers: readonly TriggerRecord[];
  persona: PersonaView | null;
  /** Why there is no persona. */
  unknown: "loading" | "failed" | undefined;
  onPersona: (persona: PersonaView) => void;
  readOnly: boolean;
  /** With the place of the row among the groups in rowsRef, for the focus to come back to. */
  onOpenPage: (page: InfoPage, row: number) => void;
  onOpenCapabilities: () => void;
  onBrowseFolder: (id: number) => void;
  onManageProviders: () => void;
  defaultFallback: FallbackChoice;
  rowsRef: React.Ref<HTMLDivElement>;
}) {
  const { device } = useClient();
  const catalogs = useModelCatalogs();
  const catalog = useModelCatalog(persona?.vendor ?? pm.vendor);
  const refreshCatalogs = useRefreshModelCatalogs();
  const archived = pm.archivedAt != null;
  const locked = readOnly || archived;
  const { data: capabilities, isLoading } = useCapabilitiesView({ kind: "pm", pmId: pm.id }, !archived);
  const saveModel = useModelSave(pm.id, onPersona);
  const fallback = useFallback(pm, defaultFallback);
  const [isPicking, setPicking] = useState(false);
  const model = persona && formatModelSummary(persona, catalog);
  const only = folders.length === 1 ? folders[0] : undefined;
  const rows = homeRows({ persona, folders, triggers, archived, project, changedCapabilities: capabilities === undefined ? null : capabilityTotals(capabilitySections(capabilities)).pinned });

  const open = (page: InfoPage, row: number) => {
    if (page === "capabilities") onOpenCapabilities();
    else if (page === "folders" && only) onBrowseFolder(only.id);
    else onOpenPage(page, row);
  };
  const pick = (next: boolean) => {
    setPicking(next);
    if (next) refreshCatalogs();
  };
  return (
    <div ref={rowsRef}>
      {!persona || (locked && !isPicking) ? <TargetSettingsRow label="Model" value={model} unknown={unknown} /> : (
        <ModelPicker
          id={`${device ?? ""}:${pm.id}`}
          open={isPicking}
          onOpenChange={pick}
          side="bottom"
          trigger={<TargetSettingsRow label="Model" value={model} />}
          value={{ vendor: persona.vendor, ...splitModelEffort(persona.vendor, persona.model, persona.effort, catalog) }}
          catalogs={catalogs}
          switchingTo={persona.switchingToVendor ?? null}
          onSave={saveModel}
          onManageProviders={onManageProviders}
          onSignIn={onManageProviders}
        />
      )}
      <TargetSettingsRow
        label="Fallback"
        error={fallback.error}
        control={<TargetSelect label="Fallback" value={fallback.value} options={fallback.options} disabled={locked} onValueChange={fallback.change} />}
      />
      {rows.map(({ page, label, value }, i) => {
        const waits = value === null && (page === "capabilities" ? isLoading : unknown === "loading");
        // An archived project has no Files to open.
        return page === "folders" && only && archived
          ? <TargetSettingsRow key={page} label={label} value={value} />
          : <TargetSettingsRow key={page} label={label} value={waits ? <Loader size="button" late /> : value} onOpen={() => open(page, i + ROWS_ABOVE)} />;
      })}
    </div>
  );
}
