import { isAstNode, unwrapExpression, type AstNode } from "./ast-guard.ts";
import { walkRuntime } from "./ui-graph.ts";
import { branchesOf, propsOf, stringsOf, type StaticProp, type StaticScope } from "./ui-static-value.ts";

export interface RowContext {
  readonly scope: StaticScope;
  readonly program: AstNode;
  /** The target or shared part a tag stands for, or null for anything else. */
  readonly partOf: (tag: AstNode) => { readonly name: string; readonly status: string } | null;
}

const elementsIn = (value: unknown): AstNode[] => {
  const found: AstNode[] = [];
  walkRuntime(value, (node) => {
    if (node.type === "JSXOpeningElement") found.push(node);
  });
  return found;
};

const shown = (children: unknown): AstNode[] =>
  (children as AstNode[]).filter((child) =>
    child.type === "JSXText" ? (child.value as string).trim() !== "" : !(child.type === "JSXExpressionContainer" && (child.expression as AstNode).type === "JSXEmptyExpression"),
  );

function isEmptyValue(node: AstNode): boolean {
  return (node.type === "Identifier" && node.name === "undefined") || (node.type === "Literal" && (node.value === null || typeof node.value === "boolean"));
}

function valueIssue(context: RowContext, value: unknown): string | null {
  for (const node of branchesOf(context.scope, value) ?? [value]) {
    const elements = elementsIn(node);
    if (elements.length > 1 || elements.some((item) => context.partOf(item.name as AstNode)?.name !== "Loader")) return "value takes muted text, or one Loader while something installs";
    if (unwrapExpression(node)?.type === "ArrayExpression") return "value takes one text";
  }
  return null;
}

function controlIssue(context: RowContext, value: unknown): string | null {
  const nodes = branchesOf(context.scope, value);
  if (!nodes) return "a control must be written in the view so that it can be checked";
  for (const node of nodes) {
    if (isEmptyValue(node)) continue;
    const opening = node.type === "JSXElement" ? (node.openingElement as AstNode) : null;
    const part = opening && context.partOf(opening.name as AstNode);
    if (!part) return "a row ends with one registered control";
    if (part.status !== "target") {
      const triggers = shown(node.children).filter((child) => child.type === "JSXElement" && context.partOf((child.openingElement as AstNode).name as AstNode)?.name === "PopoverTrigger");
      if (part.name !== "Popover" || triggers.length !== 1) return "a row ends with one registered control";
    }
  }
  return null;
}

function inlineActionIssue(context: RowContext, value: unknown): string | null {
  const props = propsOf(context.scope, value);
  const hint = "inlineAction takes only { kind: copy or reset, label, onClick }";
  if (!props) return hint;
  if (props.length === 0) return null;
  const names = new Set(props.map(([name]) => name));
  if (names.size !== 3 || !["kind", "label", "onClick"].every((name) => names.has(name))) return hint;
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
      return stringsOf(context.scope, isAstNode(value) && value.type === "JSXExpressionContainer" ? value.expression : value);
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
    const issue = controlIssue(context, control[1]);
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
  const checks = { value: valueIssue, control: controlIssue, inlineAction: inlineActionIssue, columns: columnsIssue };
  for (const [name, check] of Object.entries(checks)) {
    for (const [key, value] of props) {
      const issue = key === name ? check(context, value) : null;
      if (issue !== null) return issue;
    }
  }
  return null;
}
