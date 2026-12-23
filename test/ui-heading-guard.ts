import { memberPropertyName, objectPropertyKeyName, unwrapExpression, type AstNode } from "./ast-guard.ts";
import { originOf, type UiGraph, type UiModule } from "./ui-graph.ts";
import { indexOf } from "./ui-module-uses.ts";
import { drawsNothing, finalValues, functionOf, isEmpty, isFunction, resultsOf, statesOf, stringsOf, textsOf, type Path, type StaticScope } from "./ui-static-value.ts";

export interface HeadingContext {
  readonly graph: UiGraph;
  readonly scope: StaticScope;
  readonly module: UiModule;
  /** True for a tag that only shows something: a layout tag, an icon or a mark. */
  readonly isPassive: (tag: AstNode) => boolean;
  /** True for the part that draws the headings of a table from its `columns`. */
  readonly isTitle: (tag: AstNode) => boolean;
  /** Classes that the layout.css of the area takes off the screen. */
  readonly hiddenClasses: ReadonlySet<string>;
}

/** The headings in one place, in order, or null when they differ between states. */
type Ids = readonly string[] | null;

/** What some code surely shows: in every state, with everything around it inside the same code visible. */
interface Seen {
  readonly ids: Ids;
  readonly text: boolean;
}

const NOTHING: Seen = { ids: [], text: false };
const UNKNOWN: Seen = { ids: [], text: true };

const joinIds = (parts: readonly Ids[]): Ids => (parts.includes(null) ? null : (parts as string[][]).flat());
const sameIds = (states: readonly Ids[]): Ids => (states.every((ids) => ids?.join("\n") === states[0]?.join("\n")) ? (states[0] ?? null) : null);
const together = (parts: readonly Seen[]): Seen => ({ ids: joinIds(parts.map(({ ids }) => ids)), text: parts.some(({ text }) => text) });
const eachState = (states: readonly Seen[]): Seen => (states.length === 0 ? NOTHING : { ids: sameIds(states.map(({ ids }) => ids)), text: states.every(({ text }) => text) });

/** A component that this file declares once. */
function localComponent({ scope }: HeadingContext, tag: AstNode): AstNode | null {
  const decl = tag.type === "JSXIdentifier" ? scope.consts.get(tag.name as string) : undefined;
  return decl ? functionOf(decl) : null;
}

/** The one place that decides whether an element takes itself and everything in it off the screen in some state. A spread that cannot be read is reported where it stands. */
export function mayHide({ scope, hiddenClasses }: HeadingContext, opening: AstNode): boolean {
  const some = (name: string, hides: (value: AstNode) => boolean): boolean => finalValues(scope, opening, name)?.some((value) => value !== undefined && hides(value)) ?? false;
  const isOn = (value: AstNode): boolean => !isEmpty(value) || value.value === true;
  return (
    some("hidden", isOn) ||
    some("aria-hidden", (value) => isOn(value) && value.value !== "false") ||
    some("className", (value) => stringsOf(scope, value)?.some((text) => text.split(/\s+/).some((name) => /(?:^|:)(?:hidden|sr-only)$/.test(name) || hiddenClasses.has(name))) ?? true)
  );
}

/** Only headings that are written out count, each with a fixed id and a text in every state. */
function titleHeadings({ scope }: HeadingContext, wanted: readonly string[], opening: AstNode): Seen {
  const heading = (item: unknown): Seen => {
    const node = unwrapExpression(item);
    const props = node?.type === "ObjectExpression" ? (node.properties as AstNode[]) : [];
    const get = (name: string): unknown => props.find((prop) => objectPropertyKeyName(prop) === name)?.value;
    const ids = props.length === 2 && get("label") !== undefined ? stringsOf(scope, get("id")) : null;
    if (ids?.length !== 1 || textsOf(scope, get("label")).some((text) => text?.trim() === "")) return NOTHING;
    return { ids: wanted.filter((id) => id === ids[0]).slice(0, 1), text: true };
  };
  return eachState((finalValues(scope, opening, "columns") ?? []).map((list) => (list?.type === "ArrayExpression" ? together((list.elements as unknown[]).map(heading)) : NOTHING)));
}

/** Reads code from the outside in, state by state. `slot` is what a component of this file got as its children. */
function look(context: HeadingContext, wanted: readonly string[], value: unknown, slot: Seen = UNKNOWN, path: Path = []): Seen {
  if (!unwrapExpression(value)) return NOTHING;
  return eachState(statesOf(context.scope, value, path, true).map((state) => lookAt(context, wanted, state, slot, [...path, state])));
}

function lookAt(context: HeadingContext, wanted: readonly string[], node: AstNode, slot: Seen, path: Path): Seen {
  const { scope } = context;
  if (drawsNothing(scope, node)) return NOTHING;
  const next = (item: unknown, inner = slot): Seen => look(context, wanted, item, inner, path);
  switch (node.type) {
    case "JSXText":
      return (node.value as string).trim() === "" ? NOTHING : UNKNOWN;
    case "JSXExpressionContainer":
      return next(node.expression);
    case "JSXEmptyExpression":
      return NOTHING;
    case "JSXFragment":
      return together((node.children as unknown[]).map((child) => next(child)));
    case "ArrayExpression":
      return together((node.elements as unknown[]).map((item) => next(item)));
    case "JSXElement": {
      const opening = node.openingElement as AstNode;
      if (mayHide(context, opening)) return NOTHING;
      const children = together((node.children as unknown[]).map((child) => next(child)));
      const component = localComponent(context, opening.name as AstNode);
      if (component) return eachState(resultsOf(component).map((result) => next(result, children)));
      if (context.isTitle(opening.name as AstNode)) return titleHeadings(context, wanted, opening);
      if (!context.isPassive(opening.name as AstNode)) return NOTHING;
      const names = (finalValues(scope, opening, "id") ?? []).flatMap((id) => (id && stringsOf(scope, id)) ?? [""]);
      const own = sameIds((names.length > 0 ? names : [""]).map((id) => wanted.filter((item) => item === id).slice(0, 1)));
      return { ids: joinIds([children.text ? own : [], children.ids]), text: children.text };
    }
    case "Identifier":
      return node.name === "children" ? slot : UNKNOWN;
    case "MemberExpression":
      return memberPropertyName(node) === "children" ? slot : UNKNOWN;
    default:
      return textsOf(scope, node).some((text) => text?.trim() === "") ? NOTHING : UNKNOWN;
  }
}

/** True when another file takes this name, so that not every place where it shows is in this file. */
const isTakenElsewhere = ({ graph, module }: HeadingContext, name: string): boolean =>
  [...graph.modules.values()].some((other) =>
    [...other.imports.values()].some((binding) => {
      const origin = other === module ? null : originOf(graph, binding);
      return origin?.file === module.file && origin.name === name;
    }),
  );

/** False where code only reads a value, such as a test, a list of dependencies or an effect, so that nothing shows there. */
function showsIn(parent: AstNode, node: AstNode): boolean {
  if (isFunction(parent)) return node === parent.body;
  switch (parent.type) {
    case "ConditionalExpression":
    case "IfStatement":
      return node !== parent.test;
    case "LogicalExpression":
      return node === parent.right || parent.operator !== "&&";
    case "MemberExpression":
      return node === parent.object && memberPropertyName(parent) !== "length";
    case "CallExpression":
      return node === parent.callee || isFunction(node);
    default:
      return !/^(?:ExpressionStatement|BinaryExpression|UnaryExpression|\w+Pattern)$/.test(parent.type);
  }
}

/**
 * Reads outward from a row and collects what stands beside it at each level.
 * What holds both the row and a heading is not judged: when it hides, the row hides with it.
 */
export function visibleHeadings(context: HeadingContext, row: AstNode, wanted: readonly string[]): Ids {
  const { parents, references } = indexOf(context.module);
  const open = new Set<string>();
  const beside = (items: readonly unknown[]): Ids => together(items.map((item) => look(context, wanted, item))).ids;

  /** Undefined when nothing shows at this place. */
  const outward = (start: AstNode, inner: Ids, until?: AstNode): Ids | undefined => {
    let ids = inner;
    let node = start;
    for (let parent = parents.get(node); parent && node !== until; [node, parent] = [parent, parents.get(parent)]) {
      const isNamed = parent.type === "VariableDeclarator" && (parent.id as AstNode).type === "Identifier";
      if (isNamed || node.type === "FunctionDeclaration") {
        const name = (isNamed ? parent.id : node.id) as AstNode | null;
        return name ? atUses(name.name as string, ids, until) : ids;
      }
      if (!showsIn(parent, node)) return undefined;
      const items = (parent.type === "ArrayExpression" ? parent.elements : /^JSX(?:Element|Fragment)$/.test(parent.type) ? parent.children : []) as unknown[];
      const at = items.indexOf(node);
      if (at === -1) continue;
      ids = joinIds([beside(items.slice(0, at)), ids, beside(items.slice(at + 1))]);
      const component = parent.type === "JSXElement" ? localComponent(context, (parent.openingElement as AstNode).name as AstNode) : null;
      if (component) ids = throughSlot(component, ids);
    }
    return ids;
  };

  const everywhere = (places: readonly AstNode[], ids: Ids, until?: AstNode): Ids[] => places.map((place) => outward(place, ids, until)).filter((found) => found !== undefined);

  /** A list, a function or a component with a name shows wherever the name is used. */
  const atUses = (name: string, ids: Ids, until?: AstNode): Ids | undefined => {
    if (context.scope.bindings.get(name) !== 1) return ids;
    if (open.has(name)) return undefined;
    open.add(name);
    const uses = everywhere(references.get(name) ?? [], ids, until);
    open.delete(name);
    return sameIds(uses.length === 0 || isTakenElsewhere(context, name) ? [...uses, ids] : uses);
  };

  /** Children of a component of this file also stand beside what the component puts around them. */
  const throughSlot = (component: AstNode, ids: Ids): Ids => {
    const slots = (references.get("children") ?? []).filter((node) => component.start <= node.start && node.end <= component.end);
    const places = everywhere(slots, ids, component);
    return places.length > 0 ? sameIds(places) : ids;
  };

  return outward(row, []) ?? null;
}
