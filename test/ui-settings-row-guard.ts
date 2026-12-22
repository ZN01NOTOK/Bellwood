import { isAstNode, unwrapExpression, type AstNode } from "./ast-guard.ts";
import { walkRuntime } from "./ui-graph.ts";
import { branchesOf, propsOf, stringsOf, tagsIn, type StaticProp, type StaticScope } from "./ui-static-value.ts";

export interface RowContext {
  readonly scope: StaticScope;
  readonly program: AstNode;
  /** The target or shared part a tag stands for, or null for anything else. */
  readonly partOf: (tag: AstNode) => { readonly name: string; readonly status: string } | null;
  /** True for a tag that only shows something: a layout tag, an icon or a mark. */
  readonly isPassive: (tag: AstNode) => boolean;
}

const NOT_REGISTERED = "a row ends with one registered control";
const UNREADABLE = "a control must be written in the view so that it can be checked";

const shown = (children: unknown): AstNode[] =>
  (children as AstNode[]).filter((child) =>
    child.type === "JSXText" ? (child.value as string).trim() !== "" : !(child.type === "JSXExpressionContainer" && (child.expression as AstNode).type === "JSXEmptyExpression"),
  );

function isEmptyValue(node: AstNode): boolean {
  return (node.type === "Identifier" && node.name === "undefined") || (node.type === "Literal" && (node.value === null || typeof node.value === "boolean"));
}

function valueIssue(context: RowContext, value: unknown): string | null {
  for (const node of branchesOf(context.scope, value) ?? [value]) {
    const elements = tagsIn(context.scope, node);
    if (elements.length > 1 || elements.some((item) => context.partOf(item.name as AstNode)?.name !== "Loader")) return "value takes muted text, or one Loader while something installs";
    if (unwrapExpression(node)?.type === "ArrayExpression") return "value takes one text";
  }
  return null;
}

/** The one button that a control shows in the row. What a menu or a popover opens is not part of the row. */
function buttonIssue(context: RowContext, value: unknown, opens = true): string | null {
  const nodes = branchesOf(context.scope, value);
  if (!nodes) return UNREADABLE;
  for (const node of nodes) {
    if (isEmptyValue(node)) continue;
    const opening = node.type === "JSXElement" ? (node.openingElement as AstNode) : null;
    const part = opening && context.partOf(opening.name as AstNode);
    if (!part || (part.status !== "target" && part.name !== "Popover")) return NOT_REGISTERED;
    const trigger = triggerOf(context, node, part.name);
    if (trigger === undefined) return NOT_REGISTERED;
    if (trigger !== null && !opens) return "the button of a menu or a popover opens nothing else";
    const nested = trigger === null ? tagsIn(context.scope, [opening!.attributes, node.children]).some((tag) => !context.isPassive(tag.name as AstNode)) : false;
    if (nested) return "a button holds only text and icons, never another action";
    const issue = trigger === null ? null : buttonIssue(context, trigger, false);
    if (issue !== null) return issue;
  }
  return null;
}

/** The button of a menu or a popover, null for a control that is a button itself, or undefined when a popover shows more than its button. */
function triggerOf(context: RowContext, element: AstNode, part: string): unknown {
  if (part !== "Popover") {
    const attributes = (element.openingElement as AstNode).attributes as AstNode[];
    const spread = attributes.flatMap((attr) => (attr.type === "JSXSpreadAttribute" ? (propsOf(context.scope, attr.argument) ?? []) : []));
    if (spread.some(([name]) => name === "trigger")) return undefined;
    const trigger = attributes.find((attr) => attr.type === "JSXAttribute" && (attr.name as AstNode).name === "trigger");
    return trigger ? contentOf(trigger.value) : null;
  }
  const triggers: AstNode[] = [];
  for (const child of shown(element.children)) {
    for (const node of branchesOf(context.scope, contentOf(child)) ?? [null]) {
      if (node && isEmptyValue(node)) continue;
      const name = node?.type === "JSXElement" ? context.partOf((node.openingElement as AstNode).name as AstNode)?.name : undefined;
      if (name === "PopoverTrigger") triggers.push(node!);
      else if (name !== "TargetPopoverContent") return undefined;
    }
  }
  const [button, ...others] = triggers.length === 1 ? shown(triggers[0]!.children) : [];
  return button && others.length === 0 ? contentOf(button) : undefined;
}

const contentOf = (node: unknown): unknown => (isAstNode(node) && node.type === "JSXExpressionContainer" ? node.expression : node);

function inlineActionIssue(context: RowContext, value: unknown): string | null {
  const props = propsOf(context.scope, value);
  const hint = "inlineAction takes only { kind: copy or reset, label, onClick }";
  if (!props) return hint;
  if (props.length === 0) return null;
  const names = new Set(props.map(([name]) => name));
  if (names.size !== 3 || !["kind", "label", "onClick"].every((name) => names.has(name)) || props.some(([name, item]) => name !== "onClick" && tagsIn(context.scope, item).length > 0)) return hint;
  return props.every(([name, item]) => name !== "kind" || (stringsOf(context.scope, item) ?? [""]).every((kind) => kind === "copy" || kind === "reset")) ? null : hint;
}

/** Visible elements with a fixed id, in source order. */
function headings(context: RowContext): string[] {
  const ids: string[] = [];
  walkRuntime(context.program, (node) => {
    if (node.type !== "JSXElement" || shown(node.children).length === 0) return;
    const attributes = ((node.openingElement as AstNode).attributes as AstNode[]).filter((attr) => attr.type === "JSXAttribute");
    const find = (name: string) => attributes.find((attr) => (attr.name as AstNode).name === name);
    const read = (name: string): string[] | null => {
      const value = find(name)?.value;
      return stringsOf(context.scope, contentOf(value));
    };
    const id = read("id");
    if (id?.length !== 1 || find("hidden") || find("aria-hidden")) return;
    if (find("className") && (read("className") ?? ["sr-only"]).some((text) => /(?:^|\s|:)(?:hidden|sr-only)(?:\s|$)/.test(text))) return;
    ids.push(id[0]!);
  });
  return ids;
}

function columnsIssue(context: RowContext, value: unknown): string | null {
  const lists = branchesOf(context.scope, value);
  if (lists?.length !== 1 || lists[0]!.type !== "ArrayExpression") return "columns must be one list written in the view";
  const ids: string[] = [];
  for (const item of lists[0]!.elements as unknown[]) {
    const props = propsOf(context.scope, item);
    const get = (name: string) => props?.filter(([key]) => key === name) ?? [];
    const [header] = get("headerId");
    const [control] = get("control");
    if (props?.length !== 2 || !header || !control) return "each column takes only { headerId, control }";
    const id = stringsOf(context.scope, header[1]);
    if (id?.length !== 1 || id[0] === "") return "each column names its heading with a fixed id";
    ids.push(id[0]!);
    const issue = buttonIssue(context, control[1]);
    if (issue !== null) return issue;
    if (branchesOf(context.scope, control[1])!.every(isEmptyValue)) return "each column has one control";
  }
  const visible = headings(context).filter((id) => ids.includes(id));
  return ids.length > 0 && visible.join("\n") === ids.join("\n") ? null : "each column needs its own visible heading, in the same order";
}

/** Checks the end of a settings row where it is used. Null means the row follows target:settings-rows. */
export function settingsRowIssue(context: RowContext, props: readonly StaticProp[], children: unknown): string | null {
  if (shown(children).length > 0) return "a settings row takes no children";
  const has = (name: string): boolean => props.some(([key]) => key === name);
  if (has("columns") && (has("value") || has("control") || has("inlineAction"))) return "columns replace value, inlineAction and control";
  const checks = { value: valueIssue, control: (from: RowContext, value: unknown) => buttonIssue(from, value), inlineAction: inlineActionIssue, columns: columnsIssue };
  for (const [name, check] of Object.entries(checks)) {
    for (const [key, value] of props) {
      const issue = key === name ? check(context, value) : null;
      if (issue !== null) return issue;
    }
  }
  return null;
}
