import { StatusShimmer } from "./StatusShimmer.tsx";
import * as RadioGroupPrimitive from "@radix-ui/react-radio-group";
import { Check, ChevronDown, ChevronRight } from "../ui/icons.ts";
import { memo, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import {
  AVAILABILITY_LABELS,
  bundledModelCatalog,
  compareCausalStamp,
  effortLabel,
  effortsFor,
  isSelectable,
  modelShortLabel,
  pickableVendorCatalogs,
  resolveExplicitRouterChoice,
  resolveRouterEffortForModel,
  resolveRouterModelPreview,
  resolveVendorRouterPreset,
  vendorLabel,
  type AgentVendor,
  type ModelCatalog,
  type RouterSettings,
  type UpdateRouterSettingsRequest,
} from "../../shared/index.ts";
import { useClient } from "../device-scope.tsx";
import { errorText, type ErrorLike } from "../format.ts";
import { cn } from "../lib/utils.ts";
import { ADD_PROVIDER_LABEL, isCatalogLoading, useModelCatalogs, useRefreshModelCatalogs, useRevalidateModels } from "../models.tsx";
import { Button } from "../ui/button.tsx";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "../ui/collapsible.tsx";
import { Drawer, DrawerContent, DrawerTitle } from "../ui/drawer.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover.tsx";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select.tsx";
import { VendorMark } from "../ui/vendor-marks.tsx";
import { RowError } from "./SettingsList.tsx";

const AUTO_VALUE = "auto";

const ROW_INTERACTIVE_CLASS = "flex h-8 w-full cursor-pointer items-center gap-3 rounded-pill px-3 text-left text-minor hover:enabled:bg-hover-strong focus-visible:outline-2 focus-visible:outline-border-focus pointer-coarse:min-h-11";
const FIELD_ROW_CLASS = "flex h-8 items-center justify-between gap-3 pointer-coarse:min-h-11";

interface RouterModelEffortFieldsProps {
  modelSelectId: string;
  effortSelectId: string;
  selectedVendor: AgentVendor;
  selectedCatalog: ModelCatalog;
  selectedChoice: { model: string; effort: string | null };
  explicitModel: string | null;
  loadingModels: boolean;
  unlistedSelectedModel: boolean;
  showEffort: boolean;
  supportedEfforts: readonly string[];
  revalidateModels: () => void;
  onModelChange: (model: string) => void;
  onEffortChange: (effort: string) => void;
}

function RouterModelEffortFields({
  modelSelectId,
  effortSelectId,
  selectedVendor,
  selectedCatalog,
  selectedChoice,
  explicitModel,
  loadingModels,
  unlistedSelectedModel,
  showEffort,
  supportedEfforts,
  revalidateModels,
  onModelChange,
  onEffortChange,
}: RouterModelEffortFieldsProps) {
  return (
    <CollapsibleContent className="grid">
      <div className={FIELD_ROW_CLASS}>
        <label htmlFor={modelSelectId} className="shrink-0 text-minor text-foreground">
          Model
        </label>
        <Select value={selectedChoice.model} onValueChange={onModelChange}>
          <SelectTrigger
            id={modelSelectId}
            aria-label="Model"
            aria-busy={loadingModels || undefined}
            variant="plain"
            onPointerDown={revalidateModels}
            onFocus={revalidateModels}
          >
            {loadingModels && explicitModel === null ? (
              <span className="inline-flex min-w-0 items-center gap-2">
                <StatusShimmer className="truncate" text="Loading models…" />
              </span>
            ) : (
              <SelectValue />
            )}
          </SelectTrigger>
          <SelectContent>
            {loadingModels ? (
              <>
                {explicitModel !== null && (
                  <SelectItem value={selectedChoice.model}>
                    {modelShortLabel(selectedVendor, selectedChoice.model, selectedCatalog)}
                  </SelectItem>
                )}
                <div role="status" className="flex items-center gap-2 px-2 py-2 text-minor text-muted-foreground">
                  <StatusShimmer className="truncate" text="Loading models…" />
                </div>
              </>
            ) : (
              <>
                {selectedCatalog.models.map((m) => (
                  <SelectItem key={m.id} value={m.id} title={m.description ?? undefined}>
                    {m.label}
                  </SelectItem>
                ))}
                {unlistedSelectedModel && (
                  <SelectItem value={selectedChoice.model}>
                    {modelShortLabel(selectedVendor, selectedChoice.model, selectedCatalog)}
                  </SelectItem>
                )}
              </>
            )}
          </SelectContent>
        </Select>
      </div>
      {showEffort && selectedChoice.effort !== null && (
        <div className={FIELD_ROW_CLASS}>
          <label htmlFor={effortSelectId} className="shrink-0 text-minor text-foreground">
            Effort
          </label>
          <Select value={selectedChoice.effort} onValueChange={onEffortChange}>
            <SelectTrigger id={effortSelectId} aria-label="Effort" variant="plain">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {supportedEfforts.map((eff) => (
                <SelectItem key={eff} value={eff}>
                  {effortLabel(eff, selectedVendor, selectedCatalog)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      )}
    </CollapsibleContent>
  );
}

interface OptimisticSettings {
  settings: RouterSettings;
  confirmed: boolean;
}

function buildAutoTriggerDisplay(
  activeResolution: ReturnType<typeof resolveRouterModelPreview>,
  catalogMap: ReadonlyMap<AgentVendor, ModelCatalog>,
  fallbackNote?: string,
) {
  if (activeResolution.ok) {
    const cat = catalogMap.get(activeResolution.vendor) ?? bundledModelCatalog(activeResolution.vendor);
    if (isCatalogLoading(cat)) {
      return {
        prefix: null,
        prefixHideClass: "",
        primary: "Auto",
        ariaLabel: "Router model: Auto",
        title: fallbackNote ? `Auto (${fallbackNote})` : "Auto",
      };
    }
    const shortModel = modelShortLabel(activeResolution.vendor, activeResolution.model, cat);
    const vLabel = vendorLabel(activeResolution.vendor);
    const baseTitle = `Auto: ${vLabel} ${shortModel}, ${effortLabel(activeResolution.effort, activeResolution.vendor, cat)}`;
    return {
      prefix: "Auto",
      prefixHideClass: "@max-[19rem]/chat:hidden",
      primary: shortModel,
      ariaLabel: `Router model: Auto ${shortModel}`,
      title: fallbackNote ? `${baseTitle} (${fallbackNote})` : baseTitle,
    };
  }
  return {
    prefix: null,
    prefixHideClass: "",
    primary: "Auto",
    ariaLabel: "Router model: Auto",
    title: "Auto",
  };
}

function buildRouterTriggerDisplay(
  effectiveSettings: RouterSettings,
  activeResolution: ReturnType<typeof resolveRouterModelPreview>,
  catalogMap: ReadonlyMap<AgentVendor, ModelCatalog>,
) {
  if (effectiveSettings.vendor === null) {
    return buildAutoTriggerDisplay(activeResolution, catalogMap);
  }

  const prefVendor = effectiveSettings.vendor;
  const prefCat = catalogMap.get(prefVendor) ?? bundledModelCatalog(prefVendor);
  if (activeResolution.ok && activeResolution.fallbackFromPreferred !== undefined) {
    const fb = activeResolution.fallbackFromPreferred;
    const fbStatus = AVAILABILITY_LABELS[fb.availability];
    const fbLabel = vendorLabel(fb.vendor);
    return buildAutoTriggerDisplay(
      activeResolution,
      catalogMap,
      fbStatus !== null ? `${fbLabel}: ${fbStatus}` : fbLabel,
    );
  }
  const prefStatus = AVAILABILITY_LABELS[prefCat.availability];
  if (prefStatus !== null) {
    const vLabel = vendorLabel(prefVendor);
    return {
      prefix: vLabel,
      prefixHideClass: "@max-[25rem]/chat:hidden",
      primary: prefStatus,
      ariaLabel: `Router model: ${vLabel} ${prefStatus}`,
      title: `${vLabel}: ${prefStatus}`,
    };
  }
  if (effectiveSettings.model === null && isCatalogLoading(prefCat)) {
    const vLabel = vendorLabel(prefVendor);
    return {
      prefix: vLabel,
      prefixHideClass: "@max-[25rem]/chat:hidden",
      primary: "Loading…",
      ariaLabel: `Router model: ${vLabel} Loading…`,
      title: `${vLabel} Loading…`,
    };
  }
  if (activeResolution.ok) {
    const cat = catalogMap.get(activeResolution.vendor) ?? bundledModelCatalog(activeResolution.vendor);
    const shortModel = modelShortLabel(activeResolution.vendor, activeResolution.model, cat);
    const vLabel = vendorLabel(activeResolution.vendor);
    return {
      prefix: vLabel,
      prefixHideClass: "@max-[25rem]/chat:hidden",
      primary: shortModel,
      ariaLabel: `Router model: ${vLabel} ${shortModel}`,
      title: `${vLabel} ${shortModel}, ${effortLabel(activeResolution.effort, activeResolution.vendor, cat)}`,
    };
  }

  const chosen = resolveExplicitRouterChoice(prefVendor, effectiveSettings, prefCat);
  const shortModel = modelShortLabel(prefVendor, chosen.model, prefCat);
  const vLabel = vendorLabel(prefVendor);
  return {
    prefix: vLabel,
    prefixHideClass: "@max-[25rem]/chat:hidden",
    primary: shortModel,
    ariaLabel: `Router model: ${vLabel} ${shortModel}`,
    title: chosen.effort === null ? `${vLabel} ${shortModel}` : `${vLabel} ${shortModel}, ${effortLabel(chosen.effort, prefVendor, prefCat)}`,
  };
}

function settingsCaughtUp(live: RouterSettings, saved: RouterSettings): boolean {
  if (live.rev !== undefined && saved.rev !== undefined) {
    return (
      compareCausalStamp(
        { rev: live.rev, writer: live.writer ?? "" },
        { rev: saved.rev, writer: saved.writer ?? "" },
      ) >= 0
    );
  }
  return live.vendor === saved.vendor && live.model === saved.model && live.effort === saved.effort;
}

export const RouterModelPicker = memo(function RouterModelPicker({
  settings,
  mobile,
  onManageProviders,
}: {
  settings: RouterSettings;
  mobile: boolean;
  onManageProviders?: (() => void) | undefined;
}) {
  const client = useClient();
  const catalogs = useModelCatalogs();
  const refreshCatalogs = useRefreshModelCatalogs();
  const revalidateModels = useRevalidateModels();

  const [open, setOpen] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [optimistic, setOptimistic] = useState<OptimisticSettings | null>(null);
  const [saveError, setSaveError] = useState<ErrorLike | null>(null);

  const seqRef = useRef(0);
  const aliveRef = useRef(true);
  const clientRef = useRef(client);
  clientRef.current = client;
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);
  useEffect(() => {
    seqRef.current += 1;
    setOptimistic(null);
    setSaveError(null);
  }, [client]);

  // Keep the last local choice until the snapshot's causal stamp (or legacy fields) catches up, so a stale echo cannot flip the picker back.
  const optimisticFresh =
    optimistic !== null && !(optimistic.confirmed && settingsCaughtUp(settings, optimistic.settings));
  if (optimistic !== null && !optimisticFresh) {
    setOptimistic(null);
  }
  const effectiveSettings = optimisticFresh ? optimistic.settings : settings;

  const catalogMap = useMemo(() => {
    const map = new Map<AgentVendor, ModelCatalog>();
    for (const c of catalogs) map.set(c.vendor, c);
    return map;
  }, [catalogs]);

  const autoResolution = useMemo(
    () => resolveRouterModelPreview(null, catalogs),
    [catalogs],
  );
  const activeResolution = useMemo(
    () => resolveRouterModelPreview(effectiveSettings, catalogs),
    [effectiveSettings, catalogs],
  );

  const autoModelShort = useMemo(() => {
    if (!autoResolution.ok) return null;
    const cat = catalogMap.get(autoResolution.vendor) ?? bundledModelCatalog(autoResolution.vendor);
    if (isCatalogLoading(cat)) return null;
    return modelShortLabel(autoResolution.vendor, autoResolution.model, cat);
  }, [autoResolution, catalogMap]);

  const triggerDisplay = useMemo(
    () => buildRouterTriggerDisplay(effectiveSettings, activeResolution, catalogMap),
    [effectiveSettings, activeResolution, catalogMap],
  );

  const listedCatalogs = useMemo(
    () => pickableVendorCatalogs(catalogs, effectiveSettings.vendor),
    [catalogs, effectiveSettings.vendor],
  );

  const showAddProvider = onManageProviders !== undefined;

  const applyUpdate = useCallback(
    async (next: UpdateRouterSettingsRequest) => {
      const submitClient = client;
      const mine = ++seqRef.current;
      setSaveError(null);
      setOptimistic({ settings: { ...next, updatedAt: settings.updatedAt }, confirmed: false });
      try {
        const res = await submitClient.putRouterSettings(next);
        if (!aliveRef.current || mine !== seqRef.current || clientRef.current !== submitClient) return;
        setOptimistic({ settings: res.settings, confirmed: true });
      } catch (err) {
        if (!aliveRef.current || mine !== seqRef.current || clientRef.current !== submitClient) return;
        setOptimistic(null);
        setSaveError(errorText(err));
      }
    },
    [client, settings.updatedAt],
  );

  const handleRadioChange = useCallback(
    (value: string) => {
      if (value === AUTO_VALUE) {
        if (effectiveSettings.vendor === null) return;
        setDetailsOpen(false);
        void applyUpdate({ vendor: null, model: null, effort: null });
        return;
      }
      const target = listedCatalogs.find((c) => c.vendor === value);
      if (!target || !isSelectable(target.availability)) return;
      if (effectiveSettings.vendor === target.vendor) return;
      const preset = resolveVendorRouterPreset(target.vendor, target);
      setDetailsOpen(false);
      void applyUpdate({
        vendor: target.vendor,
        model: preset.model,
        effort: preset.effort,
      });
    },
    [effectiveSettings.vendor, listedCatalogs, applyUpdate],
  );

  const selectedVendor = effectiveSettings.vendor;
  const selectedCatalog =
    selectedVendor !== null ? (catalogMap.get(selectedVendor) ?? bundledModelCatalog(selectedVendor)) : null;
  const selectedChoice = useMemo(
    () =>
      selectedVendor !== null && selectedCatalog !== null
        ? resolveExplicitRouterChoice(selectedVendor, effectiveSettings, selectedCatalog)
        : null,
    [selectedVendor, selectedCatalog, effectiveSettings],
  );
  const supportedEfforts = useMemo(
    () =>
      selectedCatalog !== null && selectedChoice !== null
        ? effortsFor(selectedCatalog, selectedChoice.model)
        : [],
    [selectedCatalog, selectedChoice],
  );
  const showEffort = supportedEfforts.length > 1;

  const handleModelChange = useCallback(
    (nextModel: string) => {
      if (selectedVendor === null || selectedCatalog === null || selectedChoice === null) return;
      if (nextModel === selectedChoice.model) return;
      const nextEffort = resolveRouterEffortForModel(selectedVendor, nextModel, selectedChoice.effort, selectedCatalog);
      void applyUpdate({
        vendor: selectedVendor,
        model: nextModel,
        effort: nextEffort,
      });
    },
    [selectedVendor, selectedCatalog, selectedChoice, applyUpdate],
  );

  const handleEffortChange = useCallback(
    (nextEffort: string) => {
      if (selectedVendor === null || selectedChoice === null) return;
      if (nextEffort === selectedChoice.effort) return;
      void applyUpdate({
        vendor: selectedVendor,
        model: selectedChoice.model,
        effort: nextEffort,
      });
    },
    [selectedVendor, selectedChoice, applyUpdate],
  );

  const handleOpenChange = useCallback(
    (nextOpen: boolean) => {
      setOpen(nextOpen);
      if (nextOpen) {
        setDetailsOpen(false);
        setSaveError(null);
        refreshCatalogs();
      }
    },
    [refreshCatalogs],
  );

  const modelSelectId = useId();
  const effortSelectId = useId();
  const isFallbackToAuto =
    effectiveSettings.vendor !== null &&
    activeResolution.ok &&
    activeResolution.fallbackFromPreferred !== undefined;
  const selectedRadioValue = isFallbackToAuto ? AUTO_VALUE : (effectiveSettings.vendor ?? AUTO_VALUE);
  const loadingSelectedModels = selectedCatalog !== null && isCatalogLoading(selectedCatalog);
  const unlistedSelectedModel =
    selectedCatalog !== null &&
    selectedChoice !== null &&
    !selectedCatalog.models.some((m) => m.id === selectedChoice.model);

  const panelBody = (
    <div className="info-list grid grid-cols-1">
      <RadioGroupPrimitive.Root
        aria-label="Router provider"
        value={selectedRadioValue}
        onValueChange={handleRadioChange}
        className="info-sec grid grid-cols-1 gap-0.5 pt-0"
      >
        <RadioGroupPrimitive.Item
          value={AUTO_VALUE}
          onClick={() => {
            if (isFallbackToAuto) handleRadioChange(AUTO_VALUE);
          }}
          className={ROW_INTERACTIVE_CLASS}
        >
          <span className="shrink-0 text-foreground">Auto</span>
          {autoModelShort !== null && (
            <span title={autoModelShort} className="info-val ml-auto min-w-0 truncate tabular-nums">
              {autoModelShort}
            </span>
          )}
          <span className={cn("size-4 shrink-0", autoModelShort === null && "ml-auto")}>
            {selectedRadioValue === AUTO_VALUE && <Check className="size-4" aria-hidden="true" />}
          </span>
        </RadioGroupPrimitive.Item>

        {listedCatalogs.map((cat) => {
          const selectable = isSelectable(cat.availability);
          const checked = selectedRadioValue === cat.vendor;
          const catLoading = isCatalogLoading(cat);
          let secondary: string | null;
          if (!selectable) {
            secondary = AVAILABILITY_LABELS[cat.availability];
          } else if (checked && selectedChoice !== null && (!catLoading || effectiveSettings.model !== null)) {
            secondary = modelShortLabel(cat.vendor, selectedChoice.model, cat);
          } else if (catLoading) {
            secondary = "Loading…";
          } else {
            const preset = resolveVendorRouterPreset(cat.vendor, cat);
            secondary = modelShortLabel(cat.vendor, preset.model, cat);
          }
          return (
            <RadioGroupPrimitive.Item
              key={cat.vendor}
              value={cat.vendor}
              disabled={!selectable}
              className={cn(
                ROW_INTERACTIVE_CLASS,
                !selectable && "disabled:cursor-default disabled:opacity-100",
              )}
            >
              <span className={cn("inline-flex shrink-0 items-center gap-2", selectable ? "text-foreground" : "text-muted-foreground")}>
                <VendorMark vendor={cat.vendor} />{cat.label}
              </span>
              {secondary !== null && (
                <span title={secondary} className="info-val ml-auto min-w-0 truncate tabular-nums">
                  {secondary}
                </span>
              )}
              {selectable && (
                <span className={cn("size-4 shrink-0", secondary === null && "ml-auto")}>
                  {checked && <Check className="size-4" aria-hidden="true" />}
                </span>
              )}
            </RadioGroupPrimitive.Item>
          );
        })}
      </RadioGroupPrimitive.Root>

      {selectedVendor !== null &&
        selectedCatalog !== null &&
        selectedChoice !== null &&
        isSelectable(selectedCatalog.availability) && (
          <Collapsible open={detailsOpen} onOpenChange={setDetailsOpen} className="info-sec">
            <CollapsibleTrigger type="button" className={cn(ROW_INTERACTIVE_CLASS, "justify-between text-foreground")}>
              <span>{showEffort ? "Model & effort" : "Model"}</span>
              <span className="info-val flex items-center gap-1.5">
                {!detailsOpen && showEffort && selectedChoice.effort !== null && (
                  <span>{effortLabel(selectedChoice.effort, selectedVendor, selectedCatalog)}</span>
                )}
                <ChevronDown
                  className={cn(
                    "info-chevron size-3.5 shrink-0 transition-transform motion-reduce:transition-none",
                    detailsOpen && "rotate-180",
                  )}
                  aria-hidden="true"
                />
              </span>
            </CollapsibleTrigger>
            <RouterModelEffortFields
              modelSelectId={modelSelectId}
              effortSelectId={effortSelectId}
              selectedVendor={selectedVendor}
              selectedCatalog={selectedCatalog}
              selectedChoice={selectedChoice}
              explicitModel={effectiveSettings.model}
              loadingModels={loadingSelectedModels}
              unlistedSelectedModel={unlistedSelectedModel}
              showEffort={showEffort}
              supportedEfforts={supportedEfforts}
              revalidateModels={revalidateModels}
              onModelChange={handleModelChange}
              onEffortChange={handleEffortChange}
            />
          </Collapsible>
        )}

      {saveError !== null && <RowError error={saveError} />}

      {showAddProvider && (
        <div className="info-sec pb-0">
          <button
            type="button"
            onClick={() => {
              flushSync(() => setOpen(false));
              onManageProviders();
            }}
            className={cn(
              ROW_INTERACTIVE_CLASS,
              "justify-between font-medium text-foreground",
            )}
          >
            <span>{ADD_PROVIDER_LABEL}</span>
            <ChevronRight className="info-chevron size-3.5 shrink-0" aria-hidden="true" />
          </button>
        </div>
      )}
    </div>
  );

  const triggerButton = (
    <Button
      type="button"
      variant="slot"
      aria-label={triggerDisplay.ariaLabel}
      title={triggerDisplay.title}
      {...(mobile ? { "aria-expanded": open, "aria-haspopup": "dialog" as const, onClick: () => handleOpenChange(!open) } : {})}
      className={cn("min-w-0 max-w-full gap-2 overflow-hidden px-3", open && "text-foreground")}
    >
      {triggerDisplay.prefix !== null && (
        <span className={cn("shrink-0 text-muted-foreground", triggerDisplay.prefixHideClass)}>
          {triggerDisplay.prefix}
        </span>
      )}
      <span className="min-w-0 truncate text-foreground">{triggerDisplay.primary}</span>
      <ChevronDown className={cn("size-3 shrink-0", !open && "text-muted-foreground")} aria-hidden="true" />
    </Button>
  );

  if (mobile) {
    return (
      <>
        {triggerButton}
        <Drawer open={open} onOpenChange={handleOpenChange} shouldScaleBackground={false}>
          <DrawerContent onCloseAutoFocus={(e) => e.preventDefault()}>
            <DrawerTitle className="sr-only">Router model</DrawerTitle>
            <div className="min-h-0 overflow-x-hidden overflow-y-auto overscroll-y-contain px-5 pt-1 pb-4">
              {panelBody}
            </div>
          </DrawerContent>
        </Drawer>
      </>
    );
  }

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>{triggerButton}</PopoverTrigger>
      <PopoverContent align="end" aria-label="Router model" className="w-88 rounded-menu p-1">
        {panelBody}
      </PopoverContent>
    </Popover>
  );
});
