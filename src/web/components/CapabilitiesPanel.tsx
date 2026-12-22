import { useId, useState, type ReactNode } from "react";
import {
  isAgentVendor,
  vendorLabel,
  vendorSupportsAnyCapabilityIsolation,
  type AgentVendor,
  type CapabilitiesPatch,
  type CapabilitiesView,
  type CapabilityScope,
} from "../../shared/index.ts";
import {
  CAPABILITY_KIND_TAGS,
  capabilityCustomized,
  capabilitySections,
  capabilityTotals,
  filterCapabilitySections,
  rowPatches,
  unitPatches,
  useCapabilitiesView,
  useCapabilityEditor,
  type CapabilityRow,
  type CapabilitySection,
  type CapabilityUnit,
} from "../capabilities-model.ts";
import type { HubClient } from "../client.ts";
import { errorText } from "../format.ts";
import { cn } from "../lib/utils.ts";
import { SettingsNavRow } from "../mobile/settings/SettingsNavRow.tsx";
import { useMobileShell } from "../shell-layout.ts";
import { Button } from "../ui/button.tsx";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "../ui/collapsible.tsx";
import { Blocks, ChevronDown, ChevronRight, Info } from "../ui/icons.ts";
import { BusyIcon } from "../ui/status-glyphs.tsx";
import { PanelState } from "../ui/panel.tsx";
import { Switch } from "../ui/switch.tsx";
import { VendorMark } from "../ui/vendor-marks.tsx";
import { SearchField } from "./SearchField.tsx";
import { CollapsibleGroup, INFO_ROW, ReadonlyValue, RowError, SettingsGroup } from "./SettingsList.tsx";

type ApplyPatches = (patches: readonly CapabilitiesPatch[]) => void;

export const countLabel = (enabled: number, total: number) => `${enabled} of ${total}`;

const audienceLabel = (vendors: readonly AgentVendor[], sharedVendors: readonly AgentVendor[]) =>
  vendors.map((v) => (sharedVendors.includes(v) ? `${vendorLabel(v)} (global)` : vendorLabel(v))).join(", ");

const sharedScopeTitle = (sharedVendors: readonly AgentVendor[]) =>
  sharedVendors.length === 0 ? undefined : `Global only in ${sharedVendors.map(vendorLabel).join(", ")}`;

export function CustomBadge() {
  return <span className="tool-badge type-meta shrink-0 px-2 py-0.5 font-medium">Custom</span>;
}

function KindTag({ kind }: { kind: CapabilityRow["kind"] }) {
  return <span data-kind={kind} className="capability-kind-tag type-meta shrink-0 rounded-xs bg-panel px-2 py-0.5 font-medium text-muted-foreground">{CAPABILITY_KIND_TAGS[kind]}</span>;
}

function Audience({
  vendors,
  sharedVendors,
  controllable,
}: {
  vendors: readonly AgentVendor[] | null;
  sharedVendors: readonly AgentVendor[];
  controllable: boolean;
}) {
  if (vendors === null) return null;
  const text = audienceLabel(vendors, controllable ? sharedVendors : []);
  return (
    <span title={text} className="type-meta max-w-full min-w-0 truncate text-muted-foreground">
      {text}
    </span>
  );
}

// Tags wrap under the name on narrow rows so the name itself never truncates early.
function Labels({ compact = false, children }: { compact?: boolean; children: ReactNode }) {
  return (
    <span className={cn("flex min-w-0 flex-auto items-center gap-x-2 gap-y-0.5", compact ? "flex-nowrap" : "flex-wrap")}>
      {children}
    </span>
  );
}

function ItemRow({
  row,
  nested,
  compact,
  disabled,
  onToggle,
}: {
  row: CapabilityRow;
  nested: boolean;
  compact: boolean;
  disabled: boolean;
  onToggle: (on: boolean) => void;
}) {
  const id = useId();
  const scopeTitle = sharedScopeTitle(row.sharedVendors);
  return (
    <div className={cn(INFO_ROW, "capability-row py-1", nested && "pl-6")}>
      <span className="flex min-w-0 flex-1 flex-col">
        <Labels compact={compact}>
          {row.controllable ? (
            <label htmlFor={id} title={row.description ?? row.key} className={cn("info-label type-row max-w-full min-w-0 truncate text-foreground", disabled ? "cursor-default" : "cursor-pointer")}>
              {row.name}
            </label>
          ) : (
            <span title={row.description ?? row.key} className="info-label type-row max-w-full min-w-0 cursor-default truncate text-foreground">
              {row.name}
            </span>
          )}
          <KindTag kind={row.kind} />
          {!compact && <Audience vendors={row.audience} sharedVendors={row.sharedVendors} controllable={row.controllable} />}
          {row.pinned && <CustomBadge />}
        </Labels>
        {!compact && row.description && <span className="capability-desc">{row.description}</span>}
      </span>
      {row.controllable ? (
        <Switch variant="settings" id={id} title={scopeTitle} checked={row.enabled} disabled={disabled} onCheckedChange={onToggle} />
      ) : (
        <ReadonlyValue title={scopeTitle}>Global only</ReadonlyValue>
      )}
    </div>
  );
}

function UnitRow({
  unit,
  view,
  expanded,
  compact,
  disabled,
  onApply,
}: {
  unit: CapabilityUnit;
  view: CapabilitiesView;
  expanded: boolean;
  compact: boolean;
  disabled: boolean;
  onApply: ApplyPatches;
}) {
  const [open, setOpen] = useState(false);
  if (unit.single) {
    const row = unit.rows[0]!;
    return (
      <ItemRow
        row={{ ...row, audience: unit.audience }}
        nested={false}
        compact={compact}
        disabled={disabled}
        onToggle={(on) => onApply(rowPatches(unit, row, on, view))}
      />
    );
  }
  const scopeTitle = sharedScopeTitle(unit.sharedVendors);
  return (
    <Collapsible open={open || expanded} onOpenChange={setOpen}>
      <div data-capability-unit={compact || undefined} className="flex min-h-8 items-center gap-2 pointer-coarse:min-h-11">
        <CollapsibleTrigger className={cn("group", INFO_ROW, "w-auto min-w-0 flex-1 self-stretch py-1 mr-0")}>
          <ChevronRight className="info-chevron size-4 shrink-0 transition-transform group-data-[state=open]:rotate-90 motion-reduce:transition-none" aria-hidden="true" />
          <Labels compact={compact}>
            <span title={unit.label} className={cn("info-label max-w-full min-w-0 truncate text-foreground", compact ? "type-control" : "type-row")}>
              {unit.label}
            </span>
            {!compact && <Audience vendors={unit.audience} sharedVendors={unit.sharedVendors} controllable={unit.controllable} />}
            {(unit.pinned > 0 || unit.pluginPinned) && <CustomBadge />}
          </Labels>
          {unit.controllable && (
            <span className={cn("info-val shrink-0 tabular-nums", compact ? "type-meta" : "type-row")}>{countLabel(unit.enabled, unit.controllableTotal)}</span>
          )}
        </CollapsibleTrigger>
        {unit.controllable ? (
          <Switch
            variant="settings"
            aria-label={unit.label}
            title={scopeTitle}
            checked={unit.enabled > 0}
            disabled={disabled}
            onCheckedChange={(on) => onApply(unitPatches(unit, on, view))}
          />
        ) : (
          <ReadonlyValue title={scopeTitle}>Global only</ReadonlyValue>
        )}
      </div>
      <CollapsibleContent className="capability-children">
        {unit.rows.map((row) => (
          <ItemRow key={row.key} row={row} nested compact={compact} disabled={disabled} onToggle={(on) => onApply(rowPatches(unit, row, on, view))} />
        ))}
      </CollapsibleContent>
    </Collapsible>
  );
}

function CompactCapabilityGroup({ section, summary, children }: {
  section: CapabilitySection;
  summary: ReactNode;
  children: ReactNode;
}) {
  const id = section.id.startsWith("vendor:") ? section.id.slice("vendor:".length) : null;
  return (
    <section aria-label={section.label} className="min-w-0 rounded-card bg-panel p-1">
      <Collapsible>
        <h3>
          <CollapsibleTrigger className="group touch-slot flex min-h-8 w-full cursor-pointer items-center gap-2 rounded-panel px-2 text-left type-section-label text-foreground hover:bg-hover focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-border-focus data-[state=open]:bg-hover">
            {isAgentVendor(id) ? <VendorMark vendor={id} /> : <Blocks className="size-4 shrink-0 text-muted-foreground" />}
            <span className="min-w-0 flex-1 truncate" title={section.label}>{section.label}</span>
            <span className="type-meta shrink-0 tabular-nums text-muted-foreground">{summary}</span>
            <ChevronDown className="size-3 shrink-0 text-muted-foreground transition-transform group-data-[state=open]:rotate-180 motion-reduce:transition-none" aria-hidden="true" />
          </CollapsibleTrigger>
        </h3>
        <CollapsibleContent className="mx-2 border-t border-border px-1">
          {children}
        </CollapsibleContent>
      </Collapsible>
    </section>
  );
}

function SectionGroup({
  section,
  view,
  searching,
  compact,
  disabled,
  onApply,
}: {
  section: CapabilitySection;
  view: CapabilitiesView;
  searching: boolean;
  compact: boolean;
  disabled: boolean;
  onApply: ApplyPatches;
}) {
  const units = section.units.map((unit) => (
    <UnitRow key={unit.id} unit={unit} view={view} expanded={searching} compact={compact} disabled={disabled} onApply={onApply} />
  ));
  const mobile = useMobileShell();
  const only = section.units.length === 1 ? section.units[0] : undefined;
  const repeated = !mobile && only?.controllable && !only.single
    && only.enabled === section.enabled && only.controllableTotal === section.controllableTotal;
  const label = section.controllable ? countLabel(section.enabled, section.controllableTotal) : "Global only";
  const summary = repeated ? <span className="group-data-[state=open]:hidden">{label}</span> : label;
  if (compact && !searching) return <CompactCapabilityGroup section={section} summary={summary}>{units}</CompactCapabilityGroup>;
  if (section.secondary && !searching) {
    return (
      <div className="info-card info-card-solo">
        <CollapsibleGroup title={section.label} summary={summary}>
          {units}
        </CollapsibleGroup>
      </div>
    );
  }
  // A lone unit row already shows the same count or scope label.
  const action = section.units.length > 1 ? <span className="tabular-nums">{summary}</span> : undefined;
  return (
    <SettingsGroup title={section.label} action={action}>
      {units}
    </SettingsGroup>
  );
}

function InheritanceGroup({
  pinned,
  customized,
  disabled,
  onEditDefaults,
  onReset,
}: {
  pinned: number;
  customized: boolean;
  disabled: boolean;
  onEditDefaults: () => void;
  onReset: () => void;
}) {
  const summary = pinned > 0 ? `${pinned} custom` : customized ? "Custom" : "Inherited";
  return (
    <SettingsGroup label="Inheritance">
      <SettingsNavRow label="Project defaults" summary={summary} onClick={onEditDefaults} />
      {customized && <SettingsNavRow label="Reset to Project defaults" chevron={false} disabled={disabled} onClick={onReset} />}
    </SettingsGroup>
  );
}

function PanelStatus({ pending, error, onRetry }: { pending: boolean; error: unknown; onRetry: () => void }) {
  if (pending) return <PanelState variant="loading" />;
  const info = errorText(error);
  return <PanelState variant="error" message={typeof info === "string" ? info : info.text} onRetry={onRetry} />;
}

export function CapabilitiesPanel({
  scope,
  client,
  lead = null,
  compact = false,
  disabled = false,
  onEditDefaults,
  toolbarAction,
}: {
  scope: CapabilityScope;
  client?: HubClient;
  lead?: AgentVendor | null;
  compact?: boolean;
  disabled?: boolean;
  onEditDefaults?: () => void;
  toolbarAction?: ReactNode;
}) {
  const { data: view, error, isPending, refetch } = useCapabilitiesView(scope, true, client);
  const editor = useCapabilityEditor(scope, client);
  const [query, setQuery] = useState("");
  // Keep the focused settings action mounted when sections appear before the toolbar.
  const toolbar = (
    <div key="toolbar" className={view === undefined ? "flex justify-end" : "info-toolbar flex items-center gap-3 py-2"}>
      {view !== undefined && (
        <>
          <SearchField label="Search capabilities" value={query} onChange={setQuery} />
          <Button type="button" variant="ghost" size="sm" className="info-toolbar-action" disabled={disabled || editor.refreshing} onClick={() => void editor.refresh()}>
            {editor.refreshing && <BusyIcon className="size-4" aria-hidden="true" />}
            Refresh
          </Button>
        </>
      )}
      {toolbarAction}
    </div>
  );
  if (view === undefined) return <>
    {toolbarAction && toolbar}
    <PanelStatus pending={isPending} error={error} onRetry={() => void refetch()} />
  </>;
  const searching = query.trim() !== "";
  const all = capabilitySections(view, lead);
  const sections = filterCapabilitySections(all, query);
  const leadSharedOnly = lead !== null && !vendorSupportsAnyCapabilityIsolation(lead, view.inventory);
  return (
    <>
      {leadSharedOnly && (
        <div className="info-sec">
          <div className="info-card">
            <div role="status" className={cn(INFO_ROW, "py-2 text-minor text-foreground")}>
              <Info className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              <span className="min-w-0 flex-1">{vendorLabel(lead)} uses global config only. Switches apply to other providers.</span>
            </div>
          </div>
        </div>
      )}
      {view.inheritance !== null && onEditDefaults !== undefined && (
        <InheritanceGroup
          pinned={capabilityTotals(all).pinned}
          customized={capabilityCustomized(view)}
          disabled={disabled}
          onEditDefaults={onEditDefaults}
          onReset={editor.reset}
        />
      )}
      {toolbar}
      {editor.error && <RowError error={editor.error} />}
      {sections.length === 0 && <PanelState variant="empty" message={searching ? "No matches" : "No capabilities found"} />}
      {sections.map((section) => (
        <SectionGroup key={section.id} section={section} view={view} searching={searching} compact={compact} disabled={disabled} onApply={editor.apply} />
      ))}
    </>
  );
}
