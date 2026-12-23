import { effortsFor, type AgentVendor, type ModelCatalog } from "../../shared/index.ts";
import { isCatalogLoading } from "../models.tsx";
import { modelOf, type AgentDraft } from "./AgentRows.tsx";

export type EditedFields = {
  readonly model?: Pick<AgentDraft, "modelChoice" | "customModel">;
  readonly effort?: string;
};

/** What you did in the picker, or null for Auto. A field you left alone is missing and follows the value in use, and what had to change with your choice is worked out in applyEdit, never kept here. */
export type ModelEdit = (EditedFields & {
  readonly vendor: AgentVendor;
  /** You picked the provider itself, so it stands without a model or an effort. */
  readonly picked?: true;
}) | null;

/** The part of an edit that still differs from the value in use, or undefined when there is none. An unchanged edit stays the same object. */
export function openEdit(edit: ModelEdit | undefined, inUse: AgentDraft | null): ModelEdit | undefined {
  if (edit === undefined) return undefined;
  if (edit === null) return inUse === null ? undefined : null;
  const from = inUse?.vendor === edit.vendor ? inUse : null;
  const picked = from === null ? edit.picked : undefined;
  const model = edit.model?.modelChoice === from?.modelChoice && edit.model?.customModel === from?.customModel ? undefined : edit.model;
  const effort = edit.effort === from?.effort ? undefined : edit.effort;
  // An effort alone says nothing about another provider.
  if (!picked && model === undefined && (effort === undefined || from === null)) return undefined;
  if (picked === edit.picked && model === edit.model && effort === edit.effort) return edit;
  return { vendor: edit.vendor, ...(picked && { picked }), ...(model && { model }), ...(effort !== undefined && { effort }) };
}

export function applyEdit(edit: ModelEdit | undefined, inUse: AgentDraft | null, catalogOf: (vendor: AgentVendor) => ModelCatalog): AgentDraft | null {
  if (edit === undefined) return inUse;
  if (edit === null) return null;
  const from = inUse?.vendor === edit.vendor ? inUse : { modelChoice: "", customModel: "", effort: "" };
  const { modelChoice, customModel } = edit.model ?? from;
  const draft = { vendor: edit.vendor, modelChoice, customModel, effort: edit.effort ?? from.effort };
  const catalog = catalogOf(edit.vendor);
  if (draft.effort === "" || effortsFor(catalog, modelOf(draft)).includes(draft.effort)) return draft;
  // A list that is still loading may not name the efforts of the model in use. You chose yours from a list, so that one is checked at once.
  if (edit.model === undefined && isCatalogLoading(catalog)) return draft;
  return { ...draft, effort: edit.model ? "" : from.effort };
}
