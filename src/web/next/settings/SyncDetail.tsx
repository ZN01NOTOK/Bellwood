import { useState } from "react";
import type { VendorSyncMcpPreviewItem, VendorSyncSkillPreviewItem } from "../../../shared/index.ts";
import { TargetSettingsRow } from "../../components/SettingsList.tsx";
import { GroupTitle } from "../../ui/row.tsx";
import { Strip } from "../../ui/strip.tsx";
import type { VendorSyncModel } from "../../vendor-sync-model.ts";
import { isSyncAddition, VENDOR_STATUS_LABELS } from "../../vendor-sync-view.ts";

export function SyncDetail({ item, vendor, locked }: { item: VendorSyncMcpPreviewItem | VendorSyncSkillPreviewItem; vendor: VendorSyncModel; locked: boolean }) {
  const [asking, ask] = useState(false);
  const mcp = "transport" in item;
  const checked = (mcp ? vendor.checkedMcp : vendor.checkedSkills).has(item.key);
  const statusText = (status: keyof typeof VENDOR_STATUS_LABELS) => {
    if (!checked && isSyncAddition(mcp ? "mcp" : "skill", status)) return "Not synced";
    if (status === "native") return "Reads it directly";
    return status === "kept" ? "Different" : VENDOR_STATUS_LABELS[status];
  };
  const count = item.vendors.filter(v => mcp ? v.status === "present" || v.status === "kept" : v.status === "symlink").length;
  const verb = mcp ? "Remove" : "Unlink";
  const canRemove = count > 0 && !(mcp && item.hostBound);
  if (asking && locked && !vendor.applying) ask(false);
  return (
    <>
      <div>
        {mcp ? (
          <>
            <Strip place="settings" news>{item.transport} — {item.maskedTarget}</Strip>
            {item.maskedAuth.length > 0 && <Strip place="settings" news>{item.maskedAuth.join(", ")}</Strip>}
            {item.usesMcpRemoteBridge && <TargetSettingsRow label="Bridge" value="mcp-remote" />}
            {item.hostBound && <Strip place="settings" news>{item.hostBound.sources.map(source => source.label).join(", ")} — {item.hostBound.reason}</Strip>}
          </>
        ) : <Strip place="settings" news>{item.projectLabel ?? "Source"} — {item.sourcePath}</Strip>}
      </div>
      <div>
        <GroupTitle name="Providers" />
        {item.vendors.map(v => <TargetSettingsRow key={v.vendor} label={v.label} value={statusText(v.status)} />)}
      </div>
      {canRemove && (
        <div>
          {!mcp && <Strip place="settings" news>Unlinking keeps the original files.</Strip>}
          <TargetSettingsRow label={mcp ? "Remove from all providers" : "Unlink"} acts
            off={locked} onOpen={() => ask(true)}
            question={asking ? {
              id: item.key, text: verb + " " + item.name + " from " + count + (count === 1 ? " provider?" : " providers?"),
              busy: vendor.applying, verb, onCancel: () => ask(false),
              onConfirm: () => { if (!locked) vendor.removeItem({ kind: mcp ? "mcp" : "skill", key: item.key }); },
            } : null} />
        </div>
      )}
    </>
  );
}
