import type { ReactNode, RefObject } from "react";
import type { AgentVendor, CapabilityScope } from "../../../shared/index.ts";
import { useEffect, useState } from "react";
import { vendorLabel, vendorSupportsAnyCapabilityIsolation } from "../../../shared/index.ts";
import { capabilitySections, filterCapabilitySections, useCapabilitiesView, useCapabilityEditor } from "../../capabilities-model.ts";
import type { HubClient } from "../../client.ts";
import { TargetSettingsRow } from "../../components/SettingsList.tsx";
import { useReadView } from "../../data-view.ts";
import { errorLine, errorText } from "../../format.ts";
import { TargetButton } from "../../ui/button.tsx";
import { Empty, Unread } from "../../ui/empty.tsx";
import { TargetField } from "../../ui/input.tsx";
import { Loader } from "../../ui/loader.tsx";
import { SettingsRefresh } from "./SettingsRefresh.tsx";
import { computerIssue } from "./computer-issue.ts";
import { TargetPanel } from "../../ui/panel.tsx";
import { GroupTitle } from "../../ui/row.tsx";
import { Strip } from "../../ui/strip.tsx";
import { Search } from "../../ui/target-icons.ts";
import { useVendorSyncSetting } from "../../vendor-sync-model.ts";
import { SyncPage } from "./SyncPage.tsx";
import { CapabilityRows } from "./CapabilityRows.tsx";

export function CapabilityPanel({ scope, client, lead, writable, computer, children, onClose, back }: {
  back: RefObject<(() => void) | null> | undefined;
  scope: CapabilityScope; client: HubClient; lead: AgentVendor | null; writable: boolean; computer: string; children: ReactNode; onClose: () => void;
}) {
  const vendor = useVendorSyncSetting(client, "capabilities", { keep: true });
  const [sync, setSync] = useState(false);
  const { preview, isEarlier, scanning, scanError, previewVendorSync, changes } = vendor;
  const isDue = !preview || isEarlier;
  useEffect(() => {
    if (writable && scope.kind !== "router" && isDue && !scanning && !scanError) previewVendorSync();
  }, [writable, scope.kind, isDue, scanning, scanError, previewVendorSync]);
  const [search, setSearch] = useState("");
  const query = useCapabilitiesView(scope, writable, client);
  const read = useReadView({ device: client.device, pmId: scope.kind === "pm" ? scope.pmId : null }, query);
  const view = read.data;
  const editor = useCapabilityEditor(scope, client);
  const error = editor.error ?? (read.error && errorText(read.error.cause));
  const issue = computerIssue(writable, computer) ?? (error && errorLine(error));
  const all = view ? capabilitySections(view, lead) : [];
  const sections = filterCapabilitySections(all, search);
  const layer = view?.inheritance?.layer;
  const changed = layer ? Object.keys(layer.overrides).length + Object.keys(layer.base).length : 0;
  if (sync) return <SyncPage vendor={vendor} writable={writable} back={back} onBack={() => setSync(false)} onClose={onClose} />;
  return (
    <TargetPanel place="settings" title="Capabilities" onClose={onClose}
      actions={<SettingsRefresh busy={editor.refreshing} disabled={!writable} refresh={() => void editor.refresh()} />}
      strip={view && issue && <Strip place="settings">{issue}</Strip>}
    >
      <div>
        {children}
        {scope.kind !== "router" && <TargetSettingsRow label="CLI config sync" value={scanning && !preview ? <Loader size="button" late /> : changes ? changes + (changes === 1 ? " change" : " changes") : undefined} onOpen={() => setSync(true)} />}
        {changed > 0 && <TargetSettingsRow label={changed + " changed here"} control={<TargetButton off={!writable} onClick={editor.reset}>Reset</TargetButton>} />}
      </div>
      <TargetField icon={<Search />} type="search" aria-label="Search capabilities" value={search} placeholder="Search" onChange={event => setSearch(event.target.value)} />
      {!view ? <Unread failed={issue} busy={editor.refreshing} onRetry={writable ? () => void editor.refresh() : undefined} /> : (
        <>
          {lead && !vendorSupportsAnyCapabilityIsolation(lead, view.inventory) && <Strip place="settings" news>{vendorLabel(lead)} uses global config only. Switches apply to other providers.</Strip>}
          {sections.length === 0 && <Empty>{search.trim() ? "No matches" : "No capabilities found"}</Empty>}
          {sections.map(section => (
            <div key={section.id}>
              <GroupTitle name={section.label} />
              {section.units.map(unit => (
                <CapabilityRows key={unit.id + String(!!search.trim())} unit={unit} view={view} writable={writable} apply={editor.apply}
                  whole={all.find(s => s.id === section.id)!.units.find(u => u.id === unit.id)!} searching={!!search.trim()} />
              ))}
            </div>
          ))}
        </>
      )}
    </TargetPanel>
  );
}
