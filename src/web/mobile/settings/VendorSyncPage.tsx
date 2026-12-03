import { Loader2 } from "../../ui/icons.ts";
import { RowError, SettingsGroup } from "../../components/SettingsList.tsx";
import { VendorSyncDetailBody, useVendorSyncConfirm } from "../../components/VendorSyncSettings.tsx";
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
          {scanning && <Loader2 aria-hidden="true" />}
          {scanning ? "Scanning…" : "Scan…"}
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
