import { Loader2 } from "../ui/icons.ts";
import type { RefObject } from "react";
import type { VendorSyncVendorBadge } from "../../shared/index.ts";
import { DRAWER_BUTTON } from "../mobile/settings/SettingsDrawer.tsx";
import { VENDOR_STATUS_LABELS, visibleMcpVendorBadges, type VendorSyncModel } from "../settings-model.ts";
import { Button } from "../ui/button.tsx";
import { Switch } from "../ui/switch.tsx";
import { HostBoundNote } from "./HostBoundNote.tsx";
import { InfoAction, ReadonlyValue, RowError, SettingsGroup, SettingsRow } from "./SettingsList.tsx";

function VendorBadges({ badges }: { badges: readonly VendorSyncVendorBadge[] }) {
  if (badges.length === 0) return null;
  return (
    <span className="mt-1.5 flex flex-wrap items-center gap-1.5">
      {badges.map((badge) => (
        <span
          key={badge.vendor}
          className="inline-flex items-center gap-1.5 rounded-xs bg-panel px-2.5 py-0.5 text-xs text-muted-foreground"
        >
          <span className="font-medium text-foreground">{badge.label}</span>
          <span>{VENDOR_STATUS_LABELS[badge.status]}</span>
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
                  <span className="font-mono text-xs break-all">{item.maskedTarget}</span>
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
                <VendorBadges badges={visibleMcpVendorBadges(item, isChecked)} />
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
            const detail = (
              <div className="flex flex-col gap-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="rounded-xs bg-panel px-2 py-0.5 text-xs text-muted-foreground">
                    {item.scope === "global" ? "Global" : (item.projectLabel ?? "Project")}
                  </span>
                  <span className="font-mono text-xs break-all">{item.sourcePath}</span>
                </div>
                {!isChecked && <span className="text-xs text-danger">Will be removed on sync</span>}
                <VendorBadges badges={item.vendors} />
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

export function VendorSyncDetailFooter({
  vendor,
  mobile,
  onCancel,
}: {
  vendor: VendorSyncModel;
  mobile: boolean;
  onCancel: () => void;
}) {
  const { applying, applyError, hasSyncableItems, applyVendorSync } = vendor;
  if (mobile) {
    return (
      <div className="grid shrink-0 grid-cols-1 gap-2 border-t border-border px-4 pt-3 pb-[calc(var(--bottom-inset)+0.75rem)]">
        {applyError !== null && <RowError error={applyError} />}
        <Button type="button" className={DRAWER_BUTTON} disabled={applying || !hasSyncableItems} onClick={applyVendorSync}>
          {applying && <Loader2 aria-hidden="true" />}
          Sync
        </Button>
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
        <div className="flex items-center justify-end gap-2">
          <Button type="button" variant="ghost" size="sm" disabled={applying} onClick={onCancel}>
            Cancel
          </Button>
          <Button type="button" size="sm" disabled={applying || !hasSyncableItems} onClick={applyVendorSync}>
            {applying && <Loader2 aria-hidden="true" />}
            Sync
          </Button>
        </div>
      </div>
    </div>
  );
}
