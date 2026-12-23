import { effortsFor, type AgentVendor, type ModelCatalog } from "../../shared/index.ts";
import { isCatalogLoading } from "../models.tsx";
import { modelOf, type AgentDraft } from "./AgentRows.tsx";

/** What you changed in the picker, or null for Auto. A field you left alone is missing and follows the value in use, so Save never writes back an older one. */
export type ModelEdit = {
  readonly vendor: AgentVendor;
  readonly model?: Pick<AgentDraft, "modelChoice" | "customModel">;
  readonly effort?: string;
} | null;

export function editOf(draft: AgentDraft | null, inUse: AgentDraft | null): ModelEdit | undefined {
  if (draft === null) return openEdit(null, inUse);
  const { vendor, modelChoice, customModel, effort } = draft;
  return openEdit({ vendor, model: { modelChoice, customModel }, effort }, inUse);
}

/** The part of an edit that still differs from the value in use, or undefined when there is none. An unchanged edit stays the same object. */
export function openEdit(edit: ModelEdit | undefined, inUse: AgentDraft | null): ModelEdit | undefined {
  if (edit === undefined) return undefined;
  if (edit === null) return inUse === null ? undefined : null;
  const from = inUse?.vendor === edit.vendor ? inUse : null;
  const model = edit.model?.modelChoice === from?.modelChoice && edit.model?.customModel === from?.customModel ? undefined : edit.model;
  const effort = edit.effort === from?.effort ? undefined : edit.effort;
  // An effort alone says nothing about another provider.
  if (model === undefined && (effort === undefined || from === null)) return undefined;
  if (model === edit.model && effort === edit.effort) return edit;
  return { vendor: edit.vendor, ...(model && { model }), ...(effort !== undefined && { effort }) };
}

export function applyEdit(edit: ModelEdit | undefined, inUse: AgentDraft | null, catalogOf: (vendor: AgentVendor) => ModelCatalog): AgentDraft | null {
  if (edit === undefined) return inUse;
  if (edit === null) return null;
  const from = inUse?.vendor === edit.vendor ? inUse : { modelChoice: "", customModel: "", effort: "" };
  const { modelChoice, customModel } = edit.model ?? from;
  const draft = { vendor: edit.vendor, modelChoice, customModel, effort: edit.effort ?? from.effort };
  if (draft.effort === "" || (edit.model && edit.effort !== undefined)) return draft;
  // Half of this pair is yours and half is in use, so the model may not have the effort.
  const catalog = catalogOf(edit.vendor);
  if (isCatalogLoading(catalog) || effortsFor(catalog, modelOf(draft)).includes(draft.effort)) return draft;
  return { ...draft, effort: edit.model ? "" : from.effort };
}
