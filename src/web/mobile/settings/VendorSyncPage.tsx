import { StatusShimmer } from "../../components/StatusShimmer.tsx";
import { BusyIcon } from "../../ui/status-glyphs.tsx";
import { RowError, SettingsGroup } from "../../components/SettingsList.tsx";
import { VendorSyncDetailBody } from "../../components/VendorSyncSettings.tsx";
import type { VendorSyncModel } from "../../settings-model.ts";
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
  if (vendor.preview === null) return null;
  return (
    <>
      {vendor.applyError && <RowError error={vendor.applyError} />}
      <Button type="button" className={DRAWER_BUTTON} disabled={vendor.applying || vendor.saving || vendor.scanning || !vendor.hasPendingChanges} onClick={vendor.applyVendorSync}>
        {vendor.applying && <BusyIcon aria-hidden="true" />}
        Sync
      </Button>
    </>
  );
}
