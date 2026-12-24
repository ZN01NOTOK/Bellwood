import type { RefObject } from "react";
import { useLayoutEffect, useState } from "react";
import { TargetSettingsRow } from "../../components/SettingsList.tsx";
import { errorLine } from "../../format.ts";
import { TargetButton } from "../../ui/button.tsx";
import { Empty, LoadFailed } from "../../ui/empty.tsx";
import { Loader } from "../../ui/loader.tsx";
import { SettingsRefresh } from "./SettingsRefresh.tsx";
import { computerIssue } from "./computer-issue.ts";
import { TargetPanel } from "../../ui/panel.tsx";
import { Strip } from "../../ui/strip.tsx";
import type { VendorSyncModel } from "../../vendor-sync-model.ts";
import { SyncDetail } from "./SyncDetail.tsx";
import { SyncRows } from "./SyncRows.tsx";

export function SyncPage({ vendor, writable, onBack, onClose, back }: {
  vendor: VendorSyncModel; writable: boolean; onBack: () => void; onClose: () => void;
  back: RefObject<(() => void) | null> | undefined;
}) {
  const [selected, select] = useState<string | null>(null);
  const { preview, scanning, applying, saving, changes, applyVendorSync, previewVendorSync, scanError, applyError, choiceError, removing } = vendor;
  const item = preview?.mcpServers.find(m => selected === "mcp:" + m.key) ?? preview?.skills.find(s => selected === "skill:" + s.key);
  if (selected && !item) select(null);
  const goBack = item ? () => select(null) : onBack;
  useLayoutEffect(() => {
    if (!back) return;
    back.current = goBack;
    return () => { back.current = null; };
  }, [back, goBack]);
  const busy = scanning || applying || saving;
  const locked = !writable || busy;
  const error = scanError ?? choiceError ?? applyError;
  const issue = computerIssue(writable) ?? (error && errorLine(error));
  const retry = scanError ? previewVendorSync : choiceError ? vendor.retryChoice : applyError && !removing ? applyVendorSync : null;
  return (
    <TargetPanel key={selected} place="settings" title={item?.name ?? "CLI config sync"} onClose={onClose} onBack={goBack}
      actions={!item && <SettingsRefresh busy={scanning} disabled={locked} refresh={previewVendorSync} />}
      strip={preview && issue && <Strip id={"sync-" + issue} place="settings" {...(writable && retry ? { action: { label: "Try again", busy: scanError ? scanning : choiceError ? saving : applying, off: busy, onClick: retry } } : {})}>{issue}</Strip>}
      foot={preview && !item && !vendor.isEmptyPreview && <TargetSettingsRow label={changes ? changes + (changes === 1 ? " change" : " changes") : "Everything is in sync"}
        control={changes > 0 && <TargetButton kind="main" busy={applying} off={locked} onClick={applyVendorSync}>Sync</TargetButton>} />}
    >
      {!preview ? issue ? <LoadFailed {...(writable ? { onRetry: previewVendorSync } : {})}>{issue}</LoadFailed> : <Loader size="page" />
        : item ? <SyncDetail key={selected} item={item} locked={locked} vendor={vendor} />
        : vendor.isEmptyPreview ? <Empty>Everything is in sync</Empty>
        : <SyncRows vendor={vendor} locked={locked} select={select} />}
    </TargetPanel>
  );
}
