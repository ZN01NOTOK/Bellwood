import { ChevronRight, Loader2 } from "../ui/icons.ts";
import { useEffect, useId, useRef, useState, type ReactNode, type RefObject } from "react";
import { cn } from "../lib/utils.ts";
import { DRAWER_BUTTON } from "../mobile/settings/SettingsDrawer.tsx";
import type { VendorSyncModel } from "../settings-model.ts";
import {
  formatVendorSyncRemovalConfirm,
  mcpSyncConclusion,
  mcpSyncDisplayBadges,
  skillSyncConclusion,
  skillSyncDisplayBadges,
  vendorSyncRemovalSummary,
  type VendorSyncConclusion,
  type VendorSyncDisplayBadge,
} from "../vendor-sync-view.ts";
import { Button } from "../ui/button.tsx";
import { Switch } from "../ui/switch.tsx";
import { InfoAction, ReadonlyValue, RowError, SettingsGroup, SettingsRow } from "./SettingsList.tsx";

function VendorSyncProviderBreakdown({ entries }: { entries: readonly VendorSyncDisplayBadge[] }) {
  if (entries.length === 0) return null;
  return (
    <ul className="grid grid-cols-1 gap-1 border-t border-border pt-2">
      {entries.map((entry) => (
        <li key={entry.vendor} className="flex items-baseline justify-between gap-3">
          <span className="min-w-0 truncate text-foreground">{entry.label}</span>
          <span className={cn("shrink-0 tabular-nums", entry.tone === "danger" ? "text-danger" : "text-muted-foreground")}>
            {entry.statusText}
          </span>
        </li>
      ))}
    </ul>
  );
}

function VendorSyncItemRow({
  label,
  conclusion,
  checked,
  disabled,
  expanded,
  onToggleExpand,
  onCheckedChange,
  details,
}: {
  label: string;
  conclusion: VendorSyncConclusion;
  checked: boolean;
  disabled: boolean;
  expanded: boolean;
  onToggleExpand: () => void;
  onCheckedChange: (checked: boolean) => void;
  details: ReactNode;
}) {
  const detailId = useId();
  const rowRef = useRef<HTMLDivElement | null>(null);
  const prevExpandedRef = useRef(expanded);

  useEffect(() => {
    const justExpanded = expanded && !prevExpandedRef.current;
    prevExpandedRef.current = expanded;
    if (!justExpanded) return;
    const el = rowRef.current;
    if (!el || typeof el.scrollIntoView !== "function") return;
    const reduced = typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    el.scrollIntoView({ block: "nearest", behavior: reduced ? "auto" : "smooth" });
  }, [expanded]);

  return (
    <div ref={rowRef} data-slot="settings-row" className="py-1">
      <div
        data-expanded={expanded || undefined}
        className="vendor-sync-row-head -mx-2 flex items-start gap-3 rounded-sm px-2 py-1 transition-colors pointer-coarse:py-1.5"
      >
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={detailId}
          onClick={onToggleExpand}
          className="group flex min-w-0 flex-1 cursor-pointer flex-col gap-0.5 rounded-sm text-left focus-visible:outline-2 focus-visible:outline-border-focus focus-visible:outline-offset-2"
        >
          <span className="flex min-h-5.5 min-w-0 items-center gap-1.5">
            <span title={label} className="truncate text-minor font-medium text-foreground">
              {label}
            </span>
            <ChevronRight
              className="info-chevron size-3 shrink-0 transition-transform duration-150 group-aria-expanded:rotate-90 motion-reduce:transition-none"
              aria-hidden="true"
            />
          </span>
          <span className={cn("text-xs leading-snug", conclusion.tone === "danger" ? "text-danger" : "text-muted-foreground")}>
            {conclusion.text}
          </span>
        </button>
        <div className="flex h-5.5 shrink-0 items-center">
          <Switch aria-label={label} checked={checked} disabled={disabled} onCheckedChange={onCheckedChange} />
        </div>
      </div>
      {expanded && (
        <div id={detailId} className="-mx-2 mt-1.5 grid min-w-0 grid-cols-1 gap-2 rounded-sm bg-panel px-3 py-2.5 text-xs">
          {details}
        </div>
      )}
    </div>
  );
}

export function VendorSyncRescanAction({ vendor, noDrag = false }: { vendor: VendorSyncModel; noDrag?: boolean }) {
  const { scanning, applying, previewVendorSync } = vendor;
  return (
    <InfoAction
      data-no-drag={noDrag ? "" : undefined}
      disabled={scanning || applying}
      onClick={previewVendorSync}
    >
      {scanning && <Loader2 className="size-3.5" aria-hidden="true" />}
      {scanning ? "Scanning…" : "Rescan"}
    </InfoAction>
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
  const { lastSummary, scanning, scanError } = vendor;
  const label = scanning ? "Scanning…" : "Scan…";
  return (
    <SettingsGroup title="Integrations">
      <SettingsRow label="Vendor sync" detail={lastSummary} error={selected ? null : scanError} selected={selected}>
        {(id) =>
          selected ? (
            <ChevronRight className="info-chevron size-3.5 shrink-0" aria-hidden="true" />
          ) : (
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
          )
        }
      </SettingsRow>
    </SettingsGroup>
  );
}

export function VendorSyncDetailBody({ vendor }: { vendor: VendorSyncModel }) {
  const { preview, checkedMcp, checkedSkills, applying, scanError, isEmptyPreview, toggleMcp, toggleSkill } = vendor;
  const [expandedKeys, setExpandedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [prevPreview, setPrevPreview] = useState(preview);
  if (preview !== prevPreview) {
    setPrevPreview(preview);
    setExpandedKeys(new Set());
  }
  const toggleExpanded = (key: string) => {
    setExpandedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };
  if (preview === null) return null;
  return (
    <>
      {scanError !== null && (
        <div className="pt-1">
          <RowError error={scanError} />
        </div>
      )}

      {isEmptyPreview && (
        <p className="py-3 text-minor text-muted-foreground">No MCP servers, skills, or cloud connectors found</p>
      )}

      {preview.mcpServers.length > 0 && (
        <SettingsGroup title="MCP servers">
          {preview.mcpServers.map((item) => {
            const isChecked = checkedMcp.has(item.key);
            const rowKey = `mcp:${item.key}`;
            const hostBoundOrigin = item.hostBound
              ? [
                  ...item.hostBound.sources.map((source) => `From ${source.label}`),
                  ...(item.hostBound.app ? [`${item.hostBound.app} app`] : []),
                ].join(", ")
              : "";
            return (
              <VendorSyncItemRow
                key={item.key}
                label={item.name}
                conclusion={mcpSyncConclusion(item, isChecked)}
                checked={isChecked}
                disabled={applying}
                expanded={expandedKeys.has(rowKey)}
                onToggleExpand={() => toggleExpanded(rowKey)}
                onCheckedChange={(on) => toggleMcp(item.key, on)}
                details={
                  <>
                    <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
                      <span className="shrink-0 font-medium text-foreground">{item.transport}</span>
                      <span className="min-w-0 max-w-full font-mono text-muted-foreground [overflow-wrap:anywhere]">
                        {item.maskedTarget}
                      </span>
                    </div>
                    {item.maskedAuth.length > 0 && (
                      <div className="min-w-0 font-mono text-muted-foreground [overflow-wrap:anywhere]">
                        {item.maskedAuth.join(", ")}
                      </div>
                    )}
                    {item.hostBound && (
                      <div className="grid min-w-0 grid-cols-1 gap-0.5 text-muted-foreground [overflow-wrap:anywhere]">
                        {hostBoundOrigin && <span className="font-medium text-foreground">{hostBoundOrigin}</span>}
                        <span>{item.hostBound.reason}</span>
                      </div>
                    )}
                    <VendorSyncProviderBreakdown entries={mcpSyncDisplayBadges(item, isChecked)} />
                  </>
                }
              />
            );
          })}
        </SettingsGroup>
      )}

      {preview.skills.length > 0 && (
        <SettingsGroup title="Skills">
          {preview.skills.map((item) => {
            const isChecked = checkedSkills.has(item.key);
            const rowKey = `skill:${item.key}`;
            return (
              <VendorSyncItemRow
                key={item.key}
                label={item.name}
                conclusion={skillSyncConclusion(item, isChecked)}
                checked={isChecked}
                disabled={applying}
                expanded={expandedKeys.has(rowKey)}
                onToggleExpand={() => toggleExpanded(rowKey)}
                onCheckedChange={(on) => toggleSkill(item.key, on)}
                details={
                  <>
                    <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
                      <span className="shrink-0 font-medium text-foreground">
                        {item.scope === "global" ? "Global" : (item.projectLabel ?? "Project")}
                      </span>
                      <span className="min-w-0 max-w-full font-mono text-muted-foreground [overflow-wrap:anywhere]">
                        {item.sourcePath}
                      </span>
                    </div>
                    <VendorSyncProviderBreakdown entries={skillSyncDisplayBadges(item, isChecked)} />
                  </>
                }
              />
            );
          })}
        </SettingsGroup>
      )}

      {preview.nonSyncable.length > 0 && (
        <SettingsGroup title="Cloud connectors">
          {preview.nonSyncable.map((item) => (
            <div key={item.key} data-slot="settings-row" className="py-1.5">
              <div className="flex min-h-5.5 items-baseline justify-between gap-3">
                <span title={item.name} className="min-w-0 truncate text-minor font-medium text-foreground">
                  {item.name}
                </span>
                <ReadonlyValue>Not syncable</ReadonlyValue>
              </div>
              <p className="mt-0.5 text-xs leading-snug text-muted-foreground">
                <span className="mr-1.5 font-medium text-foreground">{item.vendorLabel}</span>
                <span>{item.reason}</span>
              </p>
            </div>
          ))}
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
    if (!vendor.hasPendingChanges) return;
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

export function VendorSyncConfirmActions({
  applying,
  mobile,
  onCancel,
  onConfirm,
}: {
  applying: boolean;
  mobile: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const size = mobile ? "default" : "sm";
  const buttonClass = mobile ? "h-11" : undefined;
  return (
    <div className="ml-auto flex items-center gap-2">
      <Button type="button" variant="ghost" size={size} className={buttonClass} disabled={applying} onClick={onCancel}>
        Cancel
      </Button>
      <Button type="button" variant="destructive" size={size} className={buttonClass} disabled={applying} onClick={onConfirm}>
        {applying && <Loader2 aria-hidden="true" />}
        Remove & sync
      </Button>
    </div>
  );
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
  const { applying, applyError, hasPendingChanges } = vendor;
  const { removals, confirming, requestSync, confirmSync, cancelConfirm } = useVendorSyncConfirm(vendor, onRegisterEscape);
  if (mobile) {
    return (
      <div className="grid shrink-0 grid-cols-1 gap-2 border-t border-border px-4 pt-3 pb-[calc(var(--bottom-inset)+0.75rem)]">
        {applyError !== null && <RowError error={applyError} />}
        {confirming ? (
          <div className="grid grid-cols-1 gap-2">
            <p className="text-center text-minor text-foreground">{formatVendorSyncRemovalConfirm(removals)}</p>
            <div className="flex items-center justify-end gap-2">
              <VendorSyncConfirmActions applying={applying} mobile onCancel={cancelConfirm} onConfirm={confirmSync} />
            </div>
          </div>
        ) : (
          <Button type="button" className={DRAWER_BUTTON} disabled={applying || !hasPendingChanges} onClick={requestSync}>
            {applying && <Loader2 aria-hidden="true" />}
            Sync
          </Button>
        )}
      </div>
    );
  }
  return (
    <div className="shrink-0 border-t border-[#efeae2] px-5 py-2.5 max-[719px]:px-4">
      <div className="mx-auto max-w-160">
        {applyError !== null && (
          <div className="pb-2">
            <RowError error={applyError} />
          </div>
        )}
        {confirming ? (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-minor text-foreground">{formatVendorSyncRemovalConfirm(removals)}</span>
            <VendorSyncConfirmActions applying={applying} mobile={false} onCancel={cancelConfirm} onConfirm={confirmSync} />
          </div>
        ) : (
          <div className="flex items-center justify-end gap-2">
            <Button type="button" size="sm" disabled={applying || !hasPendingChanges} onClick={requestSync}>
              {applying && <Loader2 aria-hidden="true" />}
              Sync
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}
