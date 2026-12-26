import { useEffect, useRef, useState } from "react";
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
import { MenuBranch, MenuBranches, MenuChoice, MenuItem, MenuLine } from "../ui/menu.tsx";
import { Popover, PopoverTrigger, TargetPopoverContent } from "../ui/popover.tsx";
import { Strip } from "../ui/strip.tsx";
import { draftOf, modelOf, settingOf, type AgentDraft } from "./AgentRows.tsx";
import { applyEdit, openEdit, type EditedFields, type ModelEdit } from "./model-edit.ts";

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

/** The one picker for a provider, a model and an effort, one row each. Nothing changes until Save, and closing it drops the draft. */
export function ModelPicker({ id, trigger, open, onOpenChange, side = "top", align = "end", ...body }: ModelPickerProps) {
  const phone = useMobileShell();
  // Whose saves are on their way. One that ends late must not unlock another.
  const [saves, setSaves] = useState<readonly string[]>([]);
  const saving = saves.includes(id);
  const setSaving = (on: boolean) => setSaves((now) => (on ? [...now, id] : now.filter((one) => one !== id)));
  const close = () => onOpenChange(false);
  const root = useRef<HTMLDivElement>(null);
  // What had the focus went away with the last draft. Radix misses that right after a row closed its choices.
  useEffect(() => {
    if (document.activeElement === document.body) root.current?.closest<HTMLElement>('[role="dialog"]')?.focus({ preventScroll: true });
  }, [id]);
  const keep = useDismissGuard(id);
  const editor = <PickerBody key={id} {...body} root={root} saving={saving} onSaving={setSaving} onClose={close} />;
  const hold = (event: Event) => {
    if (saving) event.preventDefault();
    else keep(event);
  };
  return (
    <Popover open={open} onOpenChange={(next) => {
      if (!saving) onOpenChange(next);
    }}>
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      {phone ? (
        <TargetWindow open={open} onClose={close} label="Change model" locked={saving} onEscape={hold} onOutside={hold}>{editor}</TargetWindow>
      ) : (
        <TargetPopoverContent className="t-model-float" side={side} align={align} aria-label="Change model" onEscapeKeyDown={hold} onInteractOutside={hold}>
          {editor}
        </TargetPopoverContent>
      )}
    </Popover>
  );
}

function PickerBody({ value, auto = false, catalogs, unavailable = {}, note, switchingTo = null, onSave, onSignIn, onManageProviders, root, saving, onSaving, onClose }: Omit<ModelPickerProps, "id" | "trigger" | "open" | "onOpenChange" | "side" | "align"> & {
  root: React.Ref<HTMLDivElement>;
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
  const [error, setError] = useState<string | null>(null);
  const alive = useRef(true);
  const field = useRef<HTMLInputElement>(null);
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
  const pending = switchingTo !== null;
  const locked = saving || pending;
  const problem = picked === null || catalog === null ? null : draftProblem(picked, catalog);
  const canSave = problem === null && state?.savable !== false && !pending && next !== undefined && !sameSetting(next, value);

  const change = (next: ModelEdit) => {
    setEdit(openEdit(next, inUse));
    setError(null);
  };
  const changeFields = (fields: EditedFields) => {
    if (picked !== null) change({ ...edit, vendor: picked.vendor, ...fields });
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
  const notice = error ?? (edit !== undefined && picked?.modelChoice !== CUSTOM_MODEL ? problem : null);
  const lines = [
    state?.limit,
    pending ? `Switching to ${vendorLabel(switchingTo)} after this turn` : note,
  ].filter((line) => line !== undefined);
  return (
    <div ref={root} className="t-model" {...scope}>
      <MenuBranches label="Model">
        <MenuBranch name="Provider" value={catalog?.label ?? (auto ? "Auto" : undefined)} disabled={locked}>
          <ProviderChoices
            catalogs={catalogs}
            unavailable={unavailable}
            picked={picked?.vendor ?? null}
            auto={auto}
            onPick={(vendor) => {
              if (vendor !== (picked?.vendor ?? null)) change(vendor === null ? null : { vendor, picked: true });
            }}
            onManage={onManageProviders && (() => {
              onClose();
              onManageProviders();
            })}
          />
        </MenuBranch>
        <ModelAndEffort draft={picked} catalog={catalog} locked={locked} field={field} onChange={changeFields} />
      </MenuBranches>
      {catalog !== null && picked?.modelChoice === CUSTOM_MODEL && (
        <div className="t-model-name">
          <TargetField
            ref={field}
            autoFocus={edit?.model?.modelChoice === CUSTOM_MODEL}
            aria-label="Model name"
            value={picked.customModel}
            disabled={locked}
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            placeholder={catalog.customModelExample ?? "Model name"}
            error={problem}
            onChange={(event) => changeFields({ model: { modelChoice: CUSTOM_MODEL, customModel: event.target.value } })}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
              event.preventDefault();
              void save();
            }}
          />
        </div>
      )}
      {catalog !== null && !isSelectable(catalog.availability) && (
        <div className="t-model-line">
          <span className="t-model-grow">{AVAILABILITY_LABELS[catalog.availability]}</span>
          {onSignIn && catalog.availability === "signed_out" && <TargetButton onClick={() => onSignIn(catalog.vendor)}>Sign in</TargetButton>}
        </div>
      )}
      {lines.map((line) => <div key={line} className="t-model-line"><span className="t-model-grow">{line}</span></div>)}
      {notice && <Strip place="picker">{notice}</Strip>}
      {(edit !== undefined || saving) && (
        <div className="t-model-actions">
          <TargetButton off={saving} onClick={onClose}>Cancel</TargetButton>
          <TargetButton kind="main" busy={saving} off={!canSave && !saving} onClick={() => void save()}>Save</TargetButton>
        </div>
      )}
    </div>
  );
}

function ProviderChoices({ catalogs, unavailable, picked, auto, onPick, onManage }: {
  catalogs: readonly ModelCatalog[];
  unavailable: Partial<Record<AgentVendor, string>>;
  picked: AgentVendor | null;
  auto: boolean;
  /** Null is Auto. */
  onPick: (vendor: AgentVendor | null) => void;
  onManage: (() => void) | undefined;
}) {
  return (
    <>
      {auto && <MenuChoice name="Auto" checked={picked === null} onSelect={() => onPick(null)} />}
      {catalogs.map((catalog) => {
        const { limit, pickable } = providerState(catalog, unavailable);
        return (
          <MenuChoice
            key={catalog.vendor}
            name={catalog.label}
            end={limit ?? AVAILABILITY_LABELS[catalog.availability] ?? undefined}
            checked={catalog.vendor === picked}
            disabled={!pickable}
            onSelect={() => onPick(catalog.vendor)}
          />
        );
      })}
      {onManage && <MenuLine />}
      {onManage && <MenuItem name="Manage providers" onSelect={onManage} />}
    </>
  );
}

/** The rows for a model and an effort. Both stay without a provider, so the window keeps its three rows. */
function ModelAndEffort({ draft, catalog, locked, field, onChange }: {
  draft: AgentDraft | null;
  catalog: ModelCatalog | null;
  locked: boolean;
  /** Where you write a name, which takes the focus after Custom…. */
  field: React.RefObject<HTMLInputElement | null>;
  /** Only the field you changed. */
  onChange: (fields: EditedFields) => void;
}) {
  const toField = useRef(false);
  if (draft === null || catalog === null) return <><MenuBranch name="Model" disabled>{null}</MenuBranch><MenuBranch name="Effort" disabled>{null}</MenuBranch></>;
  const models = modelChoices(catalog, draft.modelChoice);
  const listed = effortsFor(catalog, modelOf(draft));
  const efforts = draft.effort === "" || listed.includes(draft.effort) ? listed : [...listed, draft.effort];
  const nameOf = (effort: string) => (effort === "" ? DEFAULT_CHOICE : effortLabel(effort, draft.vendor, catalog));
  return (
    <>
      <MenuBranch
        name="Model"
        value={models.find(({ id }) => id === draft.modelChoice)?.name ?? CUSTOM_NAME}
        disabled={locked}
        onClosed={(event) => {
          if (!toField.current) return;
          toField.current = false;
          event.preventDefault();
        }}
      >
        {isCatalogLoading(catalog) ? <div className="t-model-wait"><Loader size="page" label="Loading models" /></div> : models.map(({ id, name, title }) => (
          <MenuChoice
            key={id}
            name={name}
            title={title}
            checked={id === draft.modelChoice}
            onSelect={() => {
              toField.current = id === CUSTOM_MODEL;
              // autoFocus handles mount. Reselecting Custom keeps the same input.
              if (toField.current) field.current?.focus();
              onChange({ model: { modelChoice: id, customModel: id === CUSTOM_MODEL ? draft.customModel : "" } });
            }}
          />
        ))}
      </MenuBranch>
      <MenuBranch name="Effort" value={nameOf(draft.effort)} disabled={locked || efforts.length === 0}>
        {["", ...efforts].map((effort) => <MenuChoice key={effort} name={nameOf(effort)} checked={effort === draft.effort} onSelect={() => onChange({ effort })} />)}
      </MenuBranch>
    </>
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

const CUSTOM_NAME = "Custom…";

function modelChoices(catalog: ModelCatalog, choice: string): { id: string; name: string; title?: string | undefined }[] {
  const unlisted = choice !== "" && choice !== CUSTOM_MODEL && !catalog.models.some((model) => model.id === choice);
  return [
    { id: "", name: defaultModelText(catalog) },
    ...catalog.models.map(({ id, label, description }) => ({ id, name: label, title: description ?? undefined })),
    ...(unlisted ? [{ id: choice, name: choice }] : []),
    ...(catalog.customModelExample === null ? [] : [{ id: CUSTOM_MODEL, name: CUSTOM_NAME }]),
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
