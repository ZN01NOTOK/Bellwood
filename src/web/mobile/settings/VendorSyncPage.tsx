import { StatusShimmer } from "../../components/StatusShimmer.tsx";
import { BusyIcon } from "../../ui/status-glyphs.tsx";
import { RowError, SettingsGroup } from "../../components/SettingsList.tsx";
import { VendorSyncConfirmActions, VendorSyncDetailBody, useVendorSyncConfirm } from "../../components/VendorSyncSettings.tsx";
import type { VendorSyncModel } from "../../settings-model.ts";
import { formatVendorSyncRemovalConfirm } from "../../vendor-sync-view.ts";
import { Button } from "../../ui/button.tsx";
import { DRAWER_BUTTON } from "./SettingsDrawer.tsx";

export function VendorSyncPage({ vendor }: { vendor: VendorSyncModel }) {
  const { preview, lastSummary, scanning, applying, scanError, previewVendorSync } = vendor;
  if (preview !== null) {
    return <VendorSyncDetailBody vendor={vendor} />;
  }
  return (
    <SettingsGroup label="Vendor sync">
      <div className="grid grid-cols-1 gap-3 py-2">
        {lastSummary !== null && <p className="text-minor leading-snug text-muted-foreground">{lastSummary}</p>}
        <Button variant="default" className={DRAWER_BUTTON} disabled={scanning || applying} onClick={previewVendorSync}>
          {scanning ? <StatusShimmer text="Scanning…" /> : "Scan…"}
        </Button>
        {scanError && <RowError error={scanError} />}
      </div>
    </SettingsGroup>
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
          <div className="flex items-center justify-end gap-2">
            <VendorSyncConfirmActions applying={vendor.applying} mobile onCancel={cancelConfirm} onConfirm={confirmSync} />
          </div>
        </div>
      ) : (
        <Button type="button" className={DRAWER_BUTTON} disabled={vendor.applying || !vendor.hasPendingChanges} onClick={requestSync}>
          {vendor.applying && <BusyIcon aria-hidden="true" />}
          Sync
        </Button>
      )}
    </>
  );
}
