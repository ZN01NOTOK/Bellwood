import { useCallback, useEffect, useId, useRef, useState } from "react";
import type * as React from "react";
import {
  AVAILABILITY_LABELS,
  bundledModelCatalog,
  checkModel,
  checkModelEffort,
  CUSTOM_MODEL,
  effortLabel,
  effortsFor,
  isSelectable,
  splitModelEffort,
  vendorLabel,
  type AgentSetting,
  type AgentVendor,
  type ModelCatalog,
} from "../../shared/index.ts";
import { MAX_MODEL_CHARS } from "../../shared/limits.ts";
import { DEFAULT_CHOICE, defaultModelText } from "../format.ts";
import { isCatalogLoading } from "../models.tsx";
import { useMobileShell } from "../shell-layout.ts";
import { useDismissGuard, usePressScope } from "../use-press-guard.ts";
import { TargetButton } from "../ui/button.tsx";
import { TargetWindow } from "../ui/dialog.tsx";
import { TargetField } from "../ui/input.tsx";
import { Loader } from "../ui/loader.tsx";
import { ChoiceList, MenuLine, type ChoiceItem } from "../ui/menu.tsx";
import { Popover, PopoverTrigger, TargetFloatTitle, TargetPopoverContent } from "../ui/popover.tsx";
import { Strip } from "../ui/strip.tsx";
import { draftOf, modelOf, settingOf, type AgentDraft } from "./AgentRows.tsx";
import { applyEdit, openEdit, type EditedFields, type ModelEdit } from "./model-edit.ts";

const AUTO = "auto";
const MANAGE = "manage";
const EFFORT_DOT_REM = { first: 5 / 16, step: 2 / 16 } as const;

export interface ModelPickerProps {
  /** Whose model this is, such as the computer and the conversation. value and onSave belong to it. A new id drops the draft, and a save on its way stays with the last one. */
  id: string;
  /** The button that opens it. */
  trigger: React.ReactElement<React.ComponentProps<"button">>;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Null is Auto, which only Router offers. */
  value: AgentSetting | null;
  auto?: boolean;
  /** Every provider to list, with those that are signed out. */
  catalogs: readonly ModelCatalog[];
  /** Why a provider cannot be used now, such as "Until 15:05". */
  unavailable?: Partial<Record<AgentVendor, string>>;
  /** One line above the buttons, such as "Applies after this turn". */
  note?: string;
  /** A provider change that waits for the turn to end. */
  switchingTo?: AgentVendor | null;
  /** Rejects with a sentence for the user when nothing was saved. */
  onSave: (value: AgentSetting | null) => Promise<void>;
  onSignIn?: (vendor: AgentVendor) => void;
  onManageProviders?: () => void;
  side?: "top" | "bottom";
  align?: "start" | "center" | "end";
}

/** The one picker for a provider, a model and an effort. Nothing changes until Save, and closing it drops the draft. */
export function ModelPicker({ id, trigger, open, onOpenChange, side = "top", align = "end", ...body }: ModelPickerProps) {
  const phone = useMobileShell();
  // Whose saves are on their way. One that ends late must not unlock another.
  const [saves, setSaves] = useState<readonly string[]>([]);
  const saving = saves.includes(id);
  const setSaving = (on: boolean) => setSaves((now) => (on ? [...now, id] : now.filter((one) => one !== id)));
  const close = () => onOpenChange(false);
  const back = useRef<(() => void) | null>(null);
  const setStep = useCallback((step: (() => void) | null) => {
    back.current = step;
  }, []);
  const float = useRef<HTMLDivElement>(null);
  // What had the focus went away with the last draft. The window of a phone keeps the focus inside by itself.
  useEffect(() => {
    if (document.activeElement === document.body) float.current?.focus({ preventScroll: true });
  }, [id]);
  const keep = useDismissGuard(id);
  const editor = <PickerBody key={id} {...body} onStep={setStep} saving={saving} onSaving={setSaving} onClose={close} />;
  const hold = (event: Event) => {
    if (saving) event.preventDefault();
    else keep(event);
  };
  // Radix reads Escape before the content does, so the step back is taken here.
  const escape = (event: KeyboardEvent) => {
    hold(event);
    if (back.current === null) return;
    event.preventDefault();
    back.current();
  };
  return (
    <Popover open={open} onOpenChange={(next) => {
      if (!saving) onOpenChange(next);
    }}>
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      {phone ? (
        <TargetWindow open={open} onClose={close} label="Change model" locked={saving} onEscape={escape} onOutside={hold}>{editor}</TargetWindow>
      ) : (
        <TargetPopoverContent ref={float} className="t-model-float" side={side} align={align} aria-label="Change model" onEscapeKeyDown={escape} onInteractOutside={hold}>
          {editor}
        </TargetPopoverContent>
      )}
    </Popover>
  );
}

function PickerBody({ value, auto = false, catalogs, unavailable = {}, note, switchingTo = null, onSave, onSignIn, onManageProviders, onStep, saving, onSaving, onClose }: Omit<ModelPickerProps, "id" | "trigger" | "open" | "onOpenChange" | "side" | "align"> & {
  /** What Escape does instead of closing the picker, or null when it closes. */
  onStep: (step: (() => void) | null) => void;
  saving: boolean;
  onSaving: (saving: boolean) => void;
  onClose: () => void;
}) {
  const catalogOf = (vendor: AgentVendor) => catalogs.find((entry) => entry.vendor === vendor) ?? bundledModelCatalog(vendor);
  const inUse = value === null ? null : draftOf(value, catalogOf(value.vendor));
  const [kept, setEdit] = useState<ModelEdit | undefined>(undefined);
  // An edit that is in use by now is over, so the next value shows again.
  const edit = openEdit(kept, inUse);
  if (edit !== kept) setEdit(edit);
  const picked = applyEdit(edit, inUse, catalogOf);
  const [listing, setListing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const alive = useRef(true);
  const root = useRef<HTMLDivElement>(null);
  const scope = usePressScope(saving ? "saving" : "");
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const catalog = picked === null ? null : catalogOf(picked.vendor);
  const result = picked === null ? null : settingOf(picked, catalog);
  const next = result === null ? null : result.ok ? result.setting : undefined;
  const state = catalog === null ? null : providerState(catalog, unavailable);
  const signedOut = catalog !== null && !isSelectable(catalog.availability);
  const pending = switchingTo !== null;
  const locked = saving || pending;
  const problem = picked === null || catalog === null ? null : draftProblem(picked, catalog);
  const canSave = problem === null && !listing && state?.savable !== false && !pending && next !== undefined && !sameSetting(next, value);

  const focusTitle = () => root.current?.querySelector<HTMLElement>(".t-float-title")?.focus();
  useEffect(() => {
    if (!listing) return;
    onStep(() => {
      setListing(false);
      focusTitle();
    });
    return () => onStep(null);
  }, [onStep, listing]);

  const change = (next: ModelEdit) => {
    setEdit(openEdit(next, inUse));
    setError(null);
  };
  const pickProvider = (id: string) => {
    if (id === MANAGE) {
      onClose();
      onManageProviders?.();
      return;
    }
    setListing(false);
    if (id === AUTO) change(null);
    else if (id !== picked?.vendor) change({ vendor: id as AgentVendor, picked: true });
    focusTitle();
  };
  const save = async () => {
    if (!canSave || saving || next === undefined) return;
    onSaving(true);
    setError(null);
    try {
      await onSave(next);
      onSaving(false);
      if (alive.current) onClose();
    } catch (reason) {
      onSaving(false);
      if (alive.current) setError(reason instanceof Error ? reason.message : String(reason));
    }
  };

  // A name you write says it under its field.
  const notice = error ?? (edit !== undefined && !listing && picked?.modelChoice !== CUSTOM_MODEL ? problem : null);
  const lines = [
    state?.limit,
    pending ? `Switching to ${vendorLabel(switchingTo)} after this turn` : note,
  ].filter((line) => line !== undefined);
  return (
    <div ref={root} className="t-model" {...scope}>
      <TargetFloatTitle expanded={listing} disabled={locked} aria-label={`Provider: ${catalog?.label ?? "Auto"}`} onClick={() => setListing(!listing)}>
        {catalog?.label ?? "Auto"}
      </TargetFloatTitle>
      {listing ? (
        <ChoiceList label="Provider" autoFocus items={providerItems(catalogs, unavailable, auto, onManageProviders !== undefined)} value={picked?.vendor ?? AUTO} onPick={pickProvider} />
      ) : (
        picked !== null && catalog !== null && <ModelAndEffort draft={picked} catalog={catalog} problem={problem} locked={locked} onChange={(fields) => change({ ...edit, vendor: picked.vendor, ...fields })} onSubmit={() => void save()} />
      )}
      {!listing && signedOut && (
        <div className="t-model-line">
          <span className="t-model-grow">{AVAILABILITY_LABELS[catalog.availability]}</span>
          {onSignIn && catalog.availability === "signed_out" && <TargetButton onClick={() => onSignIn(catalog.vendor)}>Sign in</TargetButton>}
        </div>
      )}
      {!listing && lines.map((line) => <div key={line} className="t-model-line"><span className="t-model-grow">{line}</span></div>)}
      {notice && <Strip place="picker">{notice}</Strip>}
      <div className="t-model-actions">
        <TargetButton off={saving} onClick={onClose}>Cancel</TargetButton>
        <TargetButton kind="main" busy={saving} off={!canSave && !saving} onClick={() => void save()}>Save</TargetButton>
      </div>
    </div>
  );
}

function ModelAndEffort({ draft, catalog, problem, locked, onChange, onSubmit }: {
  draft: AgentDraft;
  catalog: ModelCatalog;
  /** Why this cannot be saved. */
  problem: string | null;
  locked: boolean;
  /** Only the field you changed. */
  onChange: (fields: EditedFields) => void;
  onSubmit: () => void;
}) {
  const field = useRef<HTMLInputElement>(null);
  const loading = isCatalogLoading(catalog);
  const custom = draft.modelChoice === CUSTOM_MODEL;
  const listed = effortsFor(catalog, modelOf(draft));
  const efforts = draft.effort === "" || listed.includes(draft.effort) ? listed : [...listed, draft.effort];
  return (
    <>
      {loading ? (
        <div className="t-model-wait"><Loader size="page" label="Loading models" /></div>
      ) : (
        <ChoiceList
          label="Model"
          items={modelItems(catalog, draft.modelChoice)}
          value={draft.modelChoice}
          disabled={locked}
          onPick={(id) => {
            onChange({ model: { modelChoice: id, customModel: id === CUSTOM_MODEL ? draft.customModel : "" } });
            if (id === CUSTOM_MODEL) requestAnimationFrame(() => field.current?.focus());
          }}
        />
      )}
      {custom && !loading && (
        <div className="t-model-name">
          <TargetField
            ref={field}
            aria-label="Model name"
            value={draft.customModel}
            disabled={locked}
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            placeholder={catalog.customModelExample ?? "Model name"}
            error={problem}
            onChange={(event) => onChange({ model: { modelChoice: CUSTOM_MODEL, customModel: event.target.value } })}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
              event.preventDefault();
              onSubmit();
            }}
          />
        </div>
      )}
      {efforts.length > 1 && (
        <>
          <MenuLine />
          <EffortDots efforts={efforts} value={draft.effort} labelOf={(effort) => effortLabel(effort, draft.vendor, catalog)} disabled={locked} onChange={(effort) => onChange({ effort })} />
        </>
      )}
    </>
  );
}

/** Dots that grow with the effort. None is filled for the default, and pressing the last filled dot goes back to it. */
function EffortDots({ efforts, value, labelOf, disabled, onChange }: {
  efforts: readonly string[];
  value: string;
  labelOf: (effort: string) => string;
  disabled: boolean;
  onChange: (effort: string) => void;
}) {
  const label = useId();
  const at = efforts.indexOf(value) + 1;
  const text = at === 0 ? DEFAULT_CHOICE : labelOf(value);
  const set = (to: number) => {
    const next = Math.min(Math.max(to, 0), efforts.length);
    if (!disabled && next !== at) onChange(next === 0 ? "" : efforts[next - 1]!);
  };
  return (
    <div className="t-model-line">
      <span id={label} className="t-model-grow">Effort</span>
      <div
        role="slider"
        tabIndex={0}
        aria-labelledby={label}
        aria-valuemin={0}
        aria-valuemax={efforts.length}
        aria-valuenow={at}
        aria-valuetext={text}
        aria-disabled={disabled || undefined}
        className="t-effort"
        onKeyDown={(event) => {
          const to = { ArrowRight: at + 1, ArrowUp: at + 1, ArrowLeft: at - 1, ArrowDown: at - 1, Home: 0, End: efforts.length }[event.key];
          if (to === undefined) return;
          event.preventDefault();
          set(to);
        }}
      >
        {efforts.map((effort, i) => {
          const size = `${EFFORT_DOT_REM.first + i * EFFORT_DOT_REM.step}rem`;
          return (
            <span key={effort} className="t-effort-stop" title={labelOf(effort)} onClick={() => set(at === i + 1 ? 0 : i + 1)}>
              <span className="t-effort-dot" data-on={i < at || undefined} style={{ width: size, height: size }} />
            </span>
          );
        })}
      </div>
      <span className="t-effort-label">{text}</span>
    </div>
  );
}

function sameSetting(a: AgentSetting | null, b: AgentSetting | null): boolean {
  return a === b || (a !== null && b !== null && a.vendor === b.vendor && a.model === b.model && a.effort === b.effort);
}

/** What a provider allows right now. The list and Save share it, because it can change while the picker is open. */
function providerState(catalog: ModelCatalog, unavailable: Partial<Record<AgentVendor, string>>): { limit: string | undefined; pickable: boolean; savable: boolean } {
  const limit = unavailable[catalog.vendor];
  return {
    limit,
    // Picking a provider that is signed out is how you get to Sign in.
    pickable: limit === undefined && catalog.availability !== "not_installed",
    savable: limit === undefined && isSelectable(catalog.availability),
  };
}

function providerItems(catalogs: readonly ModelCatalog[], unavailable: Partial<Record<AgentVendor, string>>, auto: boolean, manage: boolean): ChoiceItem[] {
  const providers = catalogs.map((catalog): ChoiceItem => {
    const { limit, pickable } = providerState(catalog, unavailable);
    const end = limit ?? AVAILABILITY_LABELS[catalog.availability];
    return { id: catalog.vendor, name: catalog.label, ...(end == null ? {} : { end }), disabled: !pickable };
  });
  return [
    ...(auto ? [{ id: AUTO, name: "Auto" }] : []),
    ...providers,
    ...(manage ? [{ id: MANAGE, name: "Manage providers", action: true }] : []),
  ];
}

function modelItems(catalog: ModelCatalog, choice: string): ChoiceItem[] {
  const unlisted = choice !== "" && choice !== CUSTOM_MODEL && !catalog.models.some((model) => model.id === choice);
  return [
    { id: "", name: defaultModelText(catalog) },
    ...catalog.models.map((model): ChoiceItem => ({ id: model.id, name: model.label, ...(model.description === null ? {} : { title: model.description }) })),
    ...(unlisted ? [{ id: choice, name: choice }] : []),
    ...(catalog.customModelExample === null ? [] : [{ id: CUSTOM_MODEL, name: "Custom…" }]),
  ];
}

/** Why a draft cannot be saved as it is shown, or null. Save, Enter and the message all go by this. */
function draftProblem(draft: AgentDraft, catalog: ModelCatalog): string | null {
  return modelNameProblem(draft) ?? effortProblem(draft, catalog);
}

/** A name can carry an effort of its own, which wins over the one that is shown. */
function effortProblem(draft: AgentDraft, catalog: ModelCatalog): string | null {
  const { vendor } = draft;
  const name = modelOf(draft);
  const effort = draft.effort || null;
  const { model, effort: sent } = splitModelEffort(vendor, name, effort, catalog);
  if (name === null || model === null) return null;
  // Whoever gets the setting splits it again, and a second effort in the name would win there.
  if (splitModelEffort(vendor, model, null, catalog).effort !== null) return "Keep only one effort in the model name";
  if (checkModelEffort(vendor, name, effort, catalog) === null) return null;
  const label = effortLabel(sent, vendor, catalog);
  const suffix = name.slice(model.length);
  if (checkModelEffort(vendor, model, sent, catalog) === null) return `The name already sets ${label}. Remove ${suffix} or set Effort to ${DEFAULT_CHOICE}`;
  return `This model has no ${label} effort. ${suffix === "" ? "Choose another effort" : `Remove ${suffix} from the name`}`;
}

function modelNameProblem(draft: AgentDraft): string | null {
  const name = draft.customModel.trim();
  if (name === "" || checkModel(draft.vendor, name) === null) return null;
  if (/\s/.test(name)) return "A model name has no spaces";
  if ([...name].length > MAX_MODEL_CHARS) return `Keep the name within ${MAX_MODEL_CHARS} characters`;
  return "A model name starts with a letter or a number and uses only . _ - : / @ [ ]";
}
