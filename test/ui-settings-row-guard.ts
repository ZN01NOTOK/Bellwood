import { UI_ROW_CONTROLS } from "../src/shared/ui-target.ts";
import { isAstNode, objectPropertyKeyName, unwrapExpression, type AstNode } from "./ast-guard.ts";
import { mayHide, visibleHeadings, type HeadingContext } from "./ui-heading-guard.ts";
import { branchesOf, finalValues, isEmpty, propsOf, stringsOf, tagsIn, type StaticProp } from "./ui-static-value.ts";

export interface RowContext extends HeadingContext {
  /** The target or shared part a tag stands for, or null for anything else. */
  readonly partOf: (tag: AstNode) => { readonly name: string; readonly status: string } | null;
}

const NOT_A_CONTROL = `a row ends with one control: ${Object.values(UI_ROW_CONTROLS).flat().join(", ")}. A Loader is a state and goes into value`;
const UNREADABLE = "a control must be written in the view so that it can be checked";

type ControlKind = keyof typeof UI_ROW_CONTROLS;
const KIND_OF = new Map<string, ControlKind>((Object.keys(UI_ROW_CONTROLS) as ControlKind[]).flatMap((kind) => UI_ROW_CONTROLS[kind].map((name): [string, ControlKind] => [name, kind])));

export const shown = (children: unknown): AstNode[] =>
  (children as AstNode[]).filter((child) =>
    child.type === "JSXText" ? (child.value as string).trim() !== "" : !(child.type === "JSXExpressionContainer" && (child.expression as AstNode).type === "JSXEmptyExpression"),
  );

function valueIssue(context: RowContext, value: unknown): string | null {
  for (const node of branchesOf(context.scope, value) ?? [value]) {
    const elements = tagsIn(context.scope, node);
    if (elements.length > 1 || elements.some((item) => context.partOf(item.name as AstNode)?.name !== "Loader")) return "value takes muted text, or one Loader while something installs";
    if (unwrapExpression(node)?.type === "ArrayExpression") return "value takes one text";
  }
  return null;
}

const elementOf = (node: AstNode): AstNode | null => (node.type === "JSXElement" ? (node.openingElement as AstNode) : null);

/** Checks every state that a control can be in. A trigger is a control that has to be a button. */
function controlIssue(context: RowContext, value: unknown, { required = false, trigger = false } = {}): string | null {
  const nodes = branchesOf(context.scope, value);
  if (!nodes) return UNREADABLE;
  const missing = trigger ? "a menu or a popover shows its button in every state" : "each column shows one control in every state";
  for (const node of nodes) {
    if (isEmpty(node)) {
      if (!required) continue;
      return missing;
    }
    const opening = elementOf(node);
    const kind = opening && KIND_OF.get(context.partOf(opening.name as AstNode)?.name ?? "");
    if (!kind) return NOT_A_CONTROL;
    if (required && mayHide(context, opening!)) return missing;
    if (trigger && kind !== "button") return `a menu or a popover opens from ${UI_ROW_CONTROLS.button.join(" or ")}`;
    if (kind === "opener") {
      const triggers = triggersOf(context, node);
      if (!triggers) return "a menu or a popover in a row shows one button, written in the view";
      const issue = triggers.map((item) => controlIssue(context, item, { required: true, trigger: true })).find((found) => found !== null);
      if (issue) return issue;
    } else if (tagsIn(context.scope, [opening!.attributes, node.children]).some((tag) => !context.isPassive(tag.name as AstNode))) return "a control holds only text and icons, never another action";
  }
  return null;
}

/** What opens a menu or a popover, in each state, or null when it cannot be told or when more than that shows in the row. */
function triggersOf(context: RowContext, element: AstNode): unknown[] | null {
  if (context.partOf(elementOf(element)!.name as AstNode)?.name !== "Popover") {
    const states = finalValues(context.scope, elementOf(element)!, "trigger");
    return states?.includes(undefined) ? null : states;
  }
  const found: AstNode[][] = [];
  for (const child of shown(element.children)) {
    const states = branchesOf(context.scope, contentOf(child)) ?? [];
    const names = states.map((node) => (isEmpty(node) ? "" : (elementOf(node) && context.partOf(elementOf(node)!.name as AstNode)?.name) ?? null));
    if (names.length > 0 && names.every((name) => name === "PopoverTrigger")) found.push(states);
    else if (names.length === 0 || !names.every((name) => name === "" || name === "TargetPopoverContent")) return null;
  }
  const isShown = found.flat().every((node) => !mayHide(context, elementOf(node)!));
  const buttons = found.length === 1 && isShown ? found[0]!.map((node) => shown(node.children)) : [];
  return buttons.length > 0 && buttons.every((children) => children.length === 1) ? buttons.map(([button]) => contentOf(button)) : null;
}

export const contentOf = (node: unknown): unknown => (isAstNode(node) && node.type === "JSXExpressionContainer" ? node.expression : node);

function inlineActionIssue(context: RowContext, value: unknown): string | null {
  const props = propsOf(context.scope, value);
  const hint = "inlineAction takes only { kind: copy or reset, label, onClick }";
  if (!props) return hint;
  if (props.length === 0) return null;
  const names = new Set(props.map(([name]) => name));
  if (names.size !== 3 || !["kind", "label", "onClick"].every((name) => names.has(name)) || props.some(([name, item]) => name !== "onClick" && tagsIn(context.scope, item).length > 0)) return hint;
  return props.every(([name, item]) => name !== "kind" || (stringsOf(context.scope, item) ?? [""]).every((kind) => kind === "copy" || kind === "reset")) ? null : hint;
}

/** A swapped row holds a field and buttons, so nothing else can be drawn in the place of a row. */
function swapIssue(context: RowContext, value: unknown): string | null {
  const props = propsOf(context.scope, value);
  if (!props) return UNREADABLE;
  for (const [, item] of props.filter(([name]) => name === "field")) {
    const nodes = branchesOf(context.scope, item);
    if (!nodes?.every((node) => isEmpty(node) || (elementOf(node) && context.partOf(elementOf(node)!.name as AstNode)?.name === "TargetField"))) return "the field of a swapped row is one TargetField, written in the view";
  }
  return null;
}

function columnsIssue(context: RowContext, row: AstNode): string | null {
  const lists = finalValues(context.scope, elementOf(row)!, "columns");
  if (lists?.length !== 1 || lists[0]?.type !== "ArrayExpression") return "columns must be one list written in the view";
  const ids: string[] = [];
  for (const item of lists[0].elements as unknown[]) {
    const [column, ...states] = branchesOf(context.scope, item) ?? [];
    const props = column?.type === "ObjectExpression" ? (column.properties as AstNode[]) : [];
    const get = (name: string) => props.find((prop) => objectPropertyKeyName(prop) === name);
    const header = get("headerId");
    const control = get("control");
    if (states.length > 0 || props.length !== 2 || !header || !control) return "each column is { headerId, control }, written out and the same in every state";
    const id = stringsOf(context.scope, header.value);
    if (id?.length !== 1 || id[0] === "") return "each column names its heading with a fixed id";
    ids.push(id[0]!);
    const issue = controlIssue(context, control.value, { required: true });
    if (issue !== null) return issue;
  }
  return ids.length > 0 && visibleHeadings(context, row, ids)?.join("\n") === ids.join("\n") ? null : "each column needs its own visible heading beside the rows, written in this file, in every state and in the same order";
}

/** Checks the end of a settings row where it is used. Null means the row follows target:settings-rows. */
export function settingsRowIssue(context: RowContext, element: AstNode, props: readonly StaticProp[]): string | null {
  const has = (name: string): boolean => props.some(([key]) => key === name);
  if (shown(element.children).length > 0 || has("children")) return "a settings row takes no children";
  if (props.some(([name, value]) => (name === "label" || name === "error") && tagsIn(context.scope, value).some((tag) => !context.isPassive(tag.name as AstNode)))) return "the name and the error of a row are text";
  if (has("columns") && (has("value") || has("control") || has("inlineAction"))) return "columns replace value, inlineAction and control";
  const checks = { value: valueIssue, control: (from: RowContext, value: unknown) => controlIssue(from, value), inlineAction: inlineActionIssue, swap: swapIssue };
  for (const [name, check] of Object.entries(checks)) {
    for (const [key, value] of props) {
      const issue = key === name ? check(context, value) : null;
      if (issue !== null) return issue;
    }
  }
  return has("columns") ? columnsIssue(context, element) : null;
}
