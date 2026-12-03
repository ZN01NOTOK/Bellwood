import { Loader2 } from "../../ui/icons.ts";
import { HostBoundNote } from "../../components/HostBoundNote.tsx";
import { ReadonlyValue, RowError, SettingsGroup, SettingsRow } from "../../components/SettingsList.tsx";
import { useVendorSyncConfirm, VendorSyncBadges } from "../../components/VendorSyncSettings.tsx";
import type { VendorSyncModel } from "../../settings-model.ts";
import {
  formatVendorSyncRemovalConfirm,
  mcpSyncDisplayBadges,
  skillSyncDisplayBadges,
  skillWillBeRemovedOnSync,
} from "../../vendor-sync-view.ts";
import { Button } from "../../ui/button.tsx";
import { DRAWER_BUTTON } from "./SettingsDrawer.tsx";
import { SwitchRow } from "./SettingsNavRow.tsx";

const CHIP = "rounded-xs bg-panel px-2 py-0.5 text-xs text-muted-foreground";
const Removed = () => <span className="text-xs text-danger">Will be removed on sync</span>;

export function VendorSyncPage({ vendor }: { vendor: VendorSyncModel }) {
  const { preview, checkedMcp, checkedSkills, summary, scanning, applying, scanError, isEmptyPreview, previewVendorSync, toggleMcp, toggleSkill } = vendor;
  return (
    <>
      <SettingsGroup label="Vendor sync">
        <div className="grid grid-cols-1 gap-3 py-2">
          <p className="text-minor leading-snug text-muted-foreground">{summary}</p>
          <Button variant={preview === null ? "default" : "outline"} className={DRAWER_BUTTON} disabled={scanning || applying} onClick={previewVendorSync}>
            {scanning && <Loader2 aria-hidden="true" />}
            {scanning ? "Scanning…" : preview !== null ? "Rescan" : "Scan…"}
          </Button>
          {scanError && <RowError error={scanError} />}
        </div>
      </SettingsGroup>

      {isEmptyPreview && <p className="py-3 text-center text-minor text-muted-foreground">No MCP servers, skills, or cloud connectors found</p>}

      {preview && preview.mcpServers.length > 0 && (
        <SettingsGroup title="MCP servers">
          {preview.mcpServers.map((item) => {
            const checked = checkedMcp.has(item.key);
            return (
              <SwitchRow
                key={item.key}
                label={item.name}
                checked={checked}
                disabled={applying}
                onCheckedChange={(on) => toggleMcp(item.key, on)}
                detail={
                  <span className="flex flex-col gap-1">
                    <span className="flex flex-wrap items-center gap-2">
                      <span className={`${CHIP} font-mono`}>{item.transport}</span>
                      <span className="font-mono text-xs break-words [overflow-wrap:anywhere]">{item.maskedTarget}</span>
                    </span>
                    {item.maskedAuth.length > 0 && (
                      <span className="flex flex-wrap items-center gap-1.5">
                        {item.maskedAuth.map((entry) => (
                          <span key={entry} className={`${CHIP} font-mono`}>
                            {entry}
                          </span>
                        ))}
                      </span>
                    )}
                    {item.hostBound && <HostBoundNote hostBound={item.hostBound} />}
                    {!checked && !item.hostBound && <Removed />}
                    <VendorSyncBadges badges={mcpSyncDisplayBadges(item, checked)} />
                  </span>
                }
              />
            );
          })}
        </SettingsGroup>
      )}

      {preview && preview.skills.length > 0 && (
        <SettingsGroup title="Skills">
          {preview.skills.map((item) => {
            const checked = checkedSkills.has(item.key);
            const willRemove = skillWillBeRemovedOnSync(item);
            return (
              <SwitchRow
                key={item.key}
                label={item.name}
                checked={checked}
                disabled={applying}
                onCheckedChange={(on) => toggleSkill(item.key, on)}
                detail={
                  <span className="flex flex-col gap-1">
                    <span className="flex flex-wrap items-center gap-2">
                      <span className={CHIP}>{item.scope === "global" ? "Global" : (item.projectLabel ?? "Project")}</span>
                      <span className="font-mono text-xs break-words [overflow-wrap:anywhere]">{item.sourcePath}</span>
                    </span>
                    {!checked && (willRemove ? <Removed /> : <span className="text-xs text-muted-foreground">Skipped on sync</span>)}
                    <VendorSyncBadges badges={skillSyncDisplayBadges(item, checked)} />
                  </span>
                }
              />
            );
          })}
        </SettingsGroup>
      )}

      {preview && preview.nonSyncable.length > 0 && (
        <SettingsGroup title="Cloud connectors">
          {preview.nonSyncable.map((item) => (
            <SettingsRow
              key={item.key}
              label={item.name}
              detail={
                <span className="flex flex-col gap-1">
                  <span className="inline-flex w-fit items-center rounded-xs bg-panel px-2.5 py-0.5 text-xs font-medium text-foreground">{item.vendorLabel}</span>
                  <span>{item.reason}</span>
                </span>
              }
            >
              {(id) => <ReadonlyValue id={id}>Not syncable</ReadonlyValue>}
            </SettingsRow>
          ))}
        </SettingsGroup>
      )}
    </>
  );
}

export function VendorSyncFooter({ vendor }: { vendor: VendorSyncModel }) {
  const { removals, confirming, requestSync, confirmSync, cancelConfirm } = useVendorSyncConfirm(vendor);
  if (vendor.preview === null) return null;
  return (
    <>
      {vendor.applyError && <RowError error={vendor.applyError} />}
      {confirming ? (
        <div className="grid grid-cols-1 gap-2">
          <p className="text-center text-minor text-foreground">{formatVendorSyncRemovalConfirm(removals)}</p>
          <Button type="button" variant="destructive" className={DRAWER_BUTTON} disabled={vendor.applying} onClick={confirmSync}>
            {vendor.applying && <Loader2 aria-hidden="true" />}
            Remove & sync
          </Button>
          <Button type="button" variant="outline" className={DRAWER_BUTTON} disabled={vendor.applying} onClick={cancelConfirm}>
            Cancel
          </Button>
        </div>
      ) : (
        <Button type="button" className={DRAWER_BUTTON} disabled={vendor.applying || !vendor.hasSyncableItems} onClick={requestSync}>
          {vendor.applying && <Loader2 aria-hidden="true" />}
          Sync
        </Button>
      )}
    </>
  );
}
