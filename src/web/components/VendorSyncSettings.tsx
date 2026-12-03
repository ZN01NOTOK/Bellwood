import { Loader2 } from "../ui/icons.ts";
import { useEffect, useState, type RefObject } from "react";
import { cn } from "../lib/utils.ts";
import { DRAWER_BUTTON } from "../mobile/settings/SettingsDrawer.tsx";
import type { VendorSyncModel } from "../settings-model.ts";
import {
  formatVendorSyncRemovalConfirm,
  mcpSyncDisplayBadges,
  skillSyncDisplayBadges,
  skillWillBeRemovedOnSync,
  vendorSyncRemovalSummary,
  type VendorSyncDisplayBadge,
} from "../vendor-sync-view.ts";
import { Button } from "../ui/button.tsx";
import { Switch } from "../ui/switch.tsx";
import { HostBoundNote } from "./HostBoundNote.tsx";
import { InfoAction, ReadonlyValue, RowError, SettingsGroup, SettingsRow } from "./SettingsList.tsx";

export function VendorSyncBadges({ badges }: { badges: readonly VendorSyncDisplayBadge[] }) {
  if (badges.length === 0) return null;
  return (
    <span className="mt-1.5 flex flex-wrap items-center gap-1.5">
      {badges.map((badge) => (
        <span
          key={badge.vendor}
          className={cn(
            "inline-flex items-center gap-1.5 rounded-xs px-2.5 py-0.5 text-xs",
            badge.tone === "danger" ? "bg-danger-soft text-danger" : "bg-panel text-muted-foreground",
          )}
        >
          <span className={cn("font-medium", badge.tone === "danger" ? "text-danger" : "text-foreground")}>{badge.label}</span>
          <span>{badge.statusText}</span>
        </span>
      ))}
    </span>
  );
}

export function VendorSyncRow({
  vendor,
  selected,
  onTrigger,
  triggerRef,
}: {
  vendor: VendorSyncModel;
  selected: boolean;
  onTrigger: () => void;
  triggerRef?: RefObject<HTMLButtonElement | null>;
}) {
  const { summary, scanning, scanError, preview } = vendor;
  const label = scanning ? "Scanning…" : selected && preview !== null ? "Rescan" : "Scan…";
  return (
    <SettingsGroup title="Integrations">
      <SettingsRow label="Vendor sync" detail={summary} error={scanError} selected={selected}>
        {(id) => (
          <InfoAction
            ref={triggerRef}
            id={id}
            aria-label={label}
            disabled={scanning}
            onClick={onTrigger}
          >
            {scanning && <Loader2 className="size-3.5" aria-hidden="true" />}
            {label}
          </InfoAction>
        )}
      </SettingsRow>
    </SettingsGroup>
  );
}

export function VendorSyncDetailBody({ vendor }: { vendor: VendorSyncModel }) {
  const { preview, checkedMcp, checkedSkills, applying, isEmptyPreview, toggleMcp, toggleSkill } = vendor;
  if (preview === null) return null;
  return (
    <>
      {isEmptyPreview && (
        <p className="py-3 text-minor text-muted-foreground">No MCP servers, skills, or cloud connectors found</p>
      )}

      {preview.mcpServers.length > 0 && (
        <SettingsGroup title="MCP servers">
          {preview.mcpServers.map((item) => {
            const isChecked = checkedMcp.has(item.key);
            const detail = (
              <div className="flex flex-col gap-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="rounded-xs bg-panel px-2 py-0.5 font-mono text-xs text-muted-foreground">
                    {item.transport}
                  </span>
                  <span className="font-mono text-xs break-words [overflow-wrap:anywhere]">{item.maskedTarget}</span>
                </div>
                {item.maskedAuth.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    {item.maskedAuth.map((entry) => (
                      <span
                        key={entry}
                        className="rounded-xs bg-panel px-2 py-0.5 font-mono text-xs text-muted-foreground"
                      >
                        {entry}
                      </span>
                    ))}
                  </div>
                )}
                {item.hostBound && <HostBoundNote hostBound={item.hostBound} />}
                {!isChecked && !item.hostBound && <span className="text-xs text-danger">Will be removed on sync</span>}
                <VendorSyncBadges badges={mcpSyncDisplayBadges(item, isChecked)} />
              </div>
            );
            return (
              <SettingsRow key={item.key} label={item.name} detail={detail}>
                {(id) => (
                  <Switch
                    id={id}
                    aria-label={item.name}
                    checked={isChecked}
                    disabled={applying}
                    onCheckedChange={(on) => toggleMcp(item.key, on)}
                  />
                )}
              </SettingsRow>
            );
          })}
        </SettingsGroup>
      )}

      {preview.skills.length > 0 && (
        <SettingsGroup title="Skills">
          {preview.skills.map((item) => {
            const isChecked = checkedSkills.has(item.key);
            const willRemove = skillWillBeRemovedOnSync(item);
            const detail = (
              <div className="flex flex-col gap-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="rounded-xs bg-panel px-2 py-0.5 text-xs text-muted-foreground">
                    {item.scope === "global" ? "Global" : (item.projectLabel ?? "Project")}
                  </span>
                  <span className="font-mono text-xs break-words [overflow-wrap:anywhere]">{item.sourcePath}</span>
                </div>
                {!isChecked && (
                  willRemove ? (
                    <span className="text-xs text-danger">Will be removed on sync</span>
                  ) : (
                    <span className="text-xs text-muted-foreground">Skipped on sync</span>
                  )
                )}
                <VendorSyncBadges badges={skillSyncDisplayBadges(item, isChecked)} />
              </div>
            );
            return (
              <SettingsRow key={item.key} label={item.name} detail={detail}>
                {(id) => (
                  <Switch
                    id={id}
                    aria-label={item.name}
                    checked={isChecked}
                    disabled={applying}
                    onCheckedChange={(on) => toggleSkill(item.key, on)}
                  />
                )}
              </SettingsRow>
            );
          })}
        </SettingsGroup>
      )}

      {preview.nonSyncable.length > 0 && (
        <SettingsGroup title="Cloud connectors">
          {preview.nonSyncable.map((item) => {
            const detail = (
              <div className="flex flex-col gap-1">
                <span className="inline-flex w-fit items-center rounded-xs bg-panel px-2.5 py-0.5 text-xs font-medium text-foreground">
                  {item.vendorLabel}
                </span>
                <span>{item.reason}</span>
              </div>
            );
            return (
              <SettingsRow key={item.key} label={item.name} detail={detail}>
                {(id) => <ReadonlyValue id={id}>Not syncable</ReadonlyValue>}
              </SettingsRow>
            );
          })}
        </SettingsGroup>
      )}
    </>
  );
}

export function useVendorSyncConfirm(
  vendor: VendorSyncModel,
  onRegisterEscape?: (handler: (() => boolean) | null) => void,
) {
  const [confirmState, setConfirmState] = useState<{
    preview: VendorSyncModel["preview"];
    checkedMcp: VendorSyncModel["checkedMcp"];
    checkedSkills: VendorSyncModel["checkedSkills"];
  } | null>(null);
  const removals = vendorSyncRemovalSummary(vendor.preview, vendor.checkedMcp, vendor.checkedSkills);
  const confirming =
    removals.total > 0 &&
    confirmState !== null &&
    confirmState.preview === vendor.preview &&
    confirmState.checkedMcp === vendor.checkedMcp &&
    confirmState.checkedSkills === vendor.checkedSkills;

  useEffect(() => {
    if (!onRegisterEscape) return;
    onRegisterEscape(() => {
      if (!confirming) return false;
      setConfirmState(null);
      return true;
    });
    return () => onRegisterEscape(null);
  }, [confirming, onRegisterEscape]);

  const requestSync = () => {
    if (removals.total > 0) {
      setConfirmState({
        preview: vendor.preview,
        checkedMcp: vendor.checkedMcp,
        checkedSkills: vendor.checkedSkills,
      });
      return;
    }
    vendor.applyVendorSync();
  };

  const confirmSync = () => {
    vendor.applyVendorSync();
  };

  const cancelConfirm = () => {
    setConfirmState(null);
  };

  return { removals, confirming, requestSync, confirmSync, cancelConfirm };
}

export function VendorSyncDetailFooter({
  vendor,
  mobile,
  onRegisterEscape,
}: {
  vendor: VendorSyncModel;
  mobile: boolean;
  onRegisterEscape?: (handler: (() => boolean) | null) => void;
}) {
  const { applying, applyError, hasSyncableItems } = vendor;
  const { removals, confirming, requestSync, confirmSync, cancelConfirm } = useVendorSyncConfirm(vendor, onRegisterEscape);
  if (mobile) {
    return (
      <div className="grid shrink-0 grid-cols-1 gap-2 border-t border-border px-4 pt-3 pb-[calc(var(--bottom-inset)+0.75rem)]">
        {applyError !== null && <RowError error={applyError} />}
        {confirming ? (
          <>
            <p className="text-center text-minor text-foreground">{formatVendorSyncRemovalConfirm(removals)}</p>
            <Button type="button" variant="destructive" className={DRAWER_BUTTON} disabled={applying} onClick={confirmSync}>
              {applying && <Loader2 aria-hidden="true" />}
              Remove & sync
            </Button>
            <Button type="button" variant="outline" className={DRAWER_BUTTON} disabled={applying} onClick={cancelConfirm}>
              Cancel
            </Button>
          </>
        ) : (
          <Button type="button" className={DRAWER_BUTTON} disabled={applying || !hasSyncableItems} onClick={requestSync}>
            {applying && <Loader2 aria-hidden="true" />}
            Sync
          </Button>
        )}
      </div>
    );
  }
  return (
    <div className="shrink-0 border-t border-[#efeae2] px-5 py-2.5">
      <div className="mx-auto max-w-160">
        {applyError !== null && (
          <div className="pb-2">
            <RowError error={applyError} />
          </div>
        )}
        {confirming ? (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-minor text-foreground">{formatVendorSyncRemovalConfirm(removals)}</span>
            <div className="ml-auto flex items-center gap-2">
              <Button type="button" variant="destructive" size="sm" disabled={applying} onClick={confirmSync}>
                {applying && <Loader2 aria-hidden="true" />}
                Remove & sync
              </Button>
              <Button type="button" variant="ghost" size="sm" disabled={applying} onClick={cancelConfirm}>
                Cancel
              </Button>
            </div>
          </div>
        ) : (
          <div className="flex items-center justify-end gap-2">
            <Button type="button" size="sm" disabled={applying || !hasSyncableItems} onClick={requestSync}>
              {applying && <Loader2 aria-hidden="true" />}
              Sync
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}
