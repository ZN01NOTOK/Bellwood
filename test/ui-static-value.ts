import { objectPropertyKeyName, templateElementText, isAstNode, memberPropertyName, unwrapExpression, type AstNode } from "./ast-guard.ts";
import { patternNames, walkRuntime, type UiModule } from "./ui-graph.ts";

const MAX_BRANCHES = 256;

/** Object literals that a helper from another file gives back, with the scope that explains their names. */
export interface SpreadHelper {
  readonly scope: StaticScope;
  readonly results: readonly AstNode[];
}

/** What a file's names stand for. A name that is declared twice, reassigned or written to stays unknown. */
export interface StaticScope {
  /** The values of constants, and functions written as statements. */
  readonly consts: ReadonlyMap<string, AstNode>;
  /** How many times each name is bound in the file, imports included. */
  readonly bindings: ReadonlyMap<string, number>;
  /** What the file calls the functions it takes from React. */
  readonly react: ReadonlyMap<string, string>;
  /** True for a call whose arguments are class names. */
  readonly isClassHelper: (callee: AstNode) => boolean;
  /** The one kind of call whose result may be spread, or null for any other value. */
  readonly helperOf: (value: AstNode) => SpreadHelper | null;
}

export type StaticProp = readonly [name: string, value: unknown];

const at = (type: string, more: object = {}): AstNode => ({ type, start: 0, end: 0, ...more });
/** Stands for a value that the source does not tell. */
export const UNREAD = at("Unread");
const ABSENT = at("Identifier", { name: "undefined" });
const NO = at("Literal", { value: false });

export function staticScope(module: UiModule, { isClassHelper = () => false, helperOf = () => null }: Partial<Pick<StaticScope, "isClassHelper" | "helperOf">> = {}): StaticScope {
  const consts = new Map<string, AstNode>();
  const bindings = new Map<string, number>([...module.imports.keys()].map((name) => [name, 1]));
  const written = new Set<string>();
  const bind = (pattern: unknown): void => {
    for (const name of patternNames(pattern)) bindings.set(name, (bindings.get(name) ?? 0) + 1);
  };
  const write = (target: unknown): void => {
    let node = unwrapExpression(target);
    while (node?.type === "MemberExpression") node = unwrapExpression(node.object);
    if (node?.type === "Identifier") written.add(node.name as string);
  };
  walkRuntime(module.program, (node) => {
    if (node.type === "VariableDeclaration") {
      for (const { id, init } of node.declarations as unknown as { id: AstNode; init: unknown }[]) {
        bind(id);
        if (node.kind === "const" && id.type === "Identifier" && isAstNode(init)) consts.set(id.name as string, init);
      }
    } else if (/Function/.test(node.type)) {
      bind(node.id);
      if (node.type === "FunctionDeclaration" && isAstNode(node.id)) consts.set(node.id.name as string, node);
      (node.params as unknown[]).forEach(bind);
    } else if (/^Class/.test(node.type)) bind(node.id);
    else if (node.type === "CatchClause") bind(node.param);
    else if (node.type === "AssignmentExpression") write(node.left);
    else if (node.type === "UpdateExpression" || (node.type === "UnaryExpression" && node.operator === "delete")) write(node.argument);
    else if (node.type === "CallExpression" && unwrapExpression(node.callee)?.type === "MemberExpression") {
      const callee = unwrapExpression(node.callee)!;
      if ((callee.object as AstNode).name === "Object") write((node.arguments as unknown[])[0]);
      else if (/^(?:push|unshift|splice|fill|copyWithin|sort|reverse)$/.test(memberPropertyName(callee) ?? "")) write(callee.object);
    }
  });
  for (const name of written) {
    const init = unwrapExpression(consts.get(name));
    if (init?.type === "Identifier") written.add(init.name as string);
  }
  for (const name of [...consts.keys()]) if (written.has(name) || bindings.get(name) !== 1) consts.delete(name);
  const react = new Map([...module.imports].flatMap(([local, { from, name }]) => (from === "react" && name !== null && bindings.get(local) === 1 ? [[local, name] as const] : [])));
  return { consts, bindings, react, isClassHelper, helperOf };
}

export const isFunction = (node: AstNode): boolean => /^(?:FunctionDeclaration|FunctionExpression|ArrowFunctionExpression)$/.test(node.type);

/** The function behind a declaration or a value, through memo(). */
export function functionOf(decl: AstNode): AstNode | null {
  let node = unwrapExpression(decl.type === "VariableDeclarator" ? decl.init : decl);
  if (node?.type === "CallExpression" && unwrapExpression(node.callee)?.name === "memo") node = unwrapExpression((node.arguments as unknown[])[0]);
  return node && isFunction(node) ? node : null;
}

type Way = "on" | "break";

/** The ways out of a statement that are neither a return nor a throw. Loops, labels and jumps count as going on. */
function waysOut(node: AstNode): ReadonlySet<Way> {
  const inTurn = (statements: readonly AstNode[]): Set<Way> => {
    const ways = new Set<Way>(["on"]);
    for (const statement of statements) {
      if (!ways.delete("on")) break;
      waysOut(statement).forEach((way) => ways.add(way));
    }
    return ways;
  };
  switch (node.type) {
    case "ReturnStatement":
    case "ThrowStatement":
      return new Set();
    case "BreakStatement":
      return new Set(["break"]);
    case "BlockStatement":
      return inTurn(node.body as AstNode[]);
    case "IfStatement":
      return new Set([...waysOut(node.consequent as AstNode), ...(node.alternate ? waysOut(node.alternate as AstNode) : ["on" as const])]);
    case "TryStatement": {
      const last = node.finalizer ? waysOut(node.finalizer as AstNode) : null;
      if (last && [...last].join() !== "on") return last;
      const handler = (node.handler as AstNode | null)?.body as AstNode | undefined;
      return new Set([...waysOut(node.block as AstNode), ...(handler ? waysOut(handler) : [])]);
    }
    case "SwitchStatement": {
      const cases = (node.cases as { test: unknown; consequent: AstNode[] }[]).map(({ consequent }) => inTurn(consequent));
      const isWhole = (node.cases as { test: unknown }[]).some(({ test }) => !test);
      return new Set(!isWhole || cases.at(-1)!.has("on") || cases.some((ways) => ways.has("break")) ? ["on"] : []);
    }
    default:
      return new Set(["on"]);
  }
}

/** Every value that a function can give back. One that can reach its end gives back nothing there. */
export function resultsOf(fn: AstNode): AstNode[] {
  const body = fn.body as AstNode;
  if (body.type !== "BlockStatement") return [body];
  const results: AstNode[] = [];
  walkRuntime(body, (node) => {
    if (isFunction(node)) return false;
    if (node.type === "ReturnStatement") results.push(isAstNode(node.argument) ? node.argument : ABSENT);
  });
  return waysOut(body).has("on") ? [...results, ABSENT] : results;
}

/** Every tag that a value puts on screen, with the constants and functions of the file followed. Event handlers draw nothing in place. */
export function tagsIn(scope: StaticScope, value: unknown): AstNode[] {
  const tags: AstNode[] = [];
  const seen = new Set<string>();
  const visit = (node: AstNode): void | false => {
    if (node.type === "JSXAttribute" && /^on[A-Z]/.test(String((node.name as AstNode).name))) return false;
    if (node.type === "JSXOpeningElement") tags.push(node);
    if (node.type !== "Identifier" || seen.has(node.name as string)) return;
    seen.add(node.name as string);
    walkRuntime(scope.consts.get(node.name as string), visit);
  };
  walkRuntime(value, visit);
  return tags;
}

/** The nodes that led to a value. Meeting one of them again means that the value depends on itself. */
export type Path = readonly AstNode[];

/** True when `||` or `??` surely goes on to its right side after this value. */
function isPassedOver(operator: unknown, node: AstNode): boolean {
  if (isEmpty(node)) return operator === "||" ? node.value !== true : typeof node.value !== "boolean";
  return operator === "||" && node.type === "Literal" && !node.value;
}

/**
 * Every state that a value can be in, with constants and conditions followed, and with `calls` also the functions of this file.
 * What cannot be told stays in the list as it is written, so that it never hides a state that can.
 */
export function statesOf(scope: StaticScope, value: unknown, path: Path = [], calls = false): AstNode[] {
  const node = unwrapExpression(value);
  if (!node || path.includes(node)) return [UNREAD];
  const follow = (next: unknown): AstNode[] => statesOf(scope, next, [...path, node], calls);
  if (node.type === "ConditionalExpression") return [...follow(node.consequent), ...follow(node.alternate)];
  if (node.type === "LogicalExpression") {
    const left = node.operator === "&&" ? [NO] : follow(node.left).filter((state) => !isPassedOver(node.operator, state));
    return [...left, ...follow(node.right)];
  }
  if (node.type === "Identifier") {
    const known = scope.consts.get(node.name as string);
    return known ? follow(known) : [node];
  }
  if (node.type === "MemberExpression") {
    const key = memberPropertyName(node);
    return follow(node.object).flatMap((object) => {
      const props = object.type === "ObjectExpression" ? propsOf(scope, object, [...path, node]) : null;
      const picked = (props ?? []).filter(([name]) => key === null || name === key);
      return picked.length === 0 ? [node] : picked.flatMap(([, item]) => follow(item));
    });
  }
  if (node.type === "CallExpression" && calls) {
    const hook = scope.react.get(String(unwrapExpression(node.callee)?.name));
    const [first] = node.arguments as unknown[];
    if (hook === "useCallback") return follow(first);
    return follow(hook === "useMemo" ? first : node.callee).flatMap((state) => {
      const fn = functionOf(state);
      return fn ? resultsOf(fn).flatMap(follow) : [node];
    });
  }
  return [node];
}

const isUnread = (node: AstNode): boolean => node === UNREAD || node.type === "MemberExpression" || (node.type === "Identifier" && node.name !== "undefined");

/** Every expression a value can be. Null means that some state cannot be told from the source. */
export function branchesOf(scope: StaticScope, value: unknown, path: Path = []): AstNode[] | null {
  const states = statesOf(scope, value, path);
  return states.some(isUnread) ? null : states;
}

/** Nothing at all, or a boolean, which React does not show. */
export const isEmpty = (node: AstNode): boolean =>
  (node.type === "Identifier" && node.name === "undefined") || (node.type === "Literal" && (node.value === null || typeof node.value === "boolean"));

const BOOLEAN_OPERATORS = new Set(["===", "!==", "==", "!=", "<", "<=", ">", ">=", "in", "instanceof"]);
const BOOLEAN_METHODS = /^(?:some|every|includes|startsWith|endsWith|isArray)$/;

/** True when the source alone tells that a value is a boolean, a function or nothing, which React does not show. What a prop or a state holds is unknown. */
export function drawsNothing(scope: StaticScope, node: AstNode): boolean {
  if (isEmpty(node) || functionOf(node)) return true;
  if (node.type === "UnaryExpression") return node.operator === "!" || node.operator === "void";
  if (node.type === "BinaryExpression") return BOOLEAN_OPERATORS.has(node.operator as string);
  const callee = node.type === "CallExpression" ? unwrapExpression(node.callee) : undefined;
  if (callee?.type === "Identifier") return callee.name === "Boolean" && !scope.bindings.has("Boolean");
  const method = (callee && memberPropertyName(callee)) ?? "";
  return BOOLEAN_METHODS.test(method) || (method === "test" && statesOf(scope, callee!.object).every(({ regex }) => regex !== undefined));
}

/** The text of each state that a value can be in, or null for a state that cannot be told. An absent value counts as an empty text. */
export function textsOf(scope: StaticScope, value: unknown, path: Path = []): (string | null)[] {
  const join = (left: readonly (string | null)[], right: readonly (string | null)[]): (string | null)[] =>
    left.length * right.length > MAX_BRANCHES ? [null] : left.flatMap((a) => right.map((b) => (a === null || b === null ? null : a + b)));
  return statesOf(scope, value, path).flatMap((node): (string | null)[] => {
    const inner = [...path, node];
    if (isEmpty(node)) return [""];
    if (node.type === "Literal" && (typeof node.value === "string" || typeof node.value === "number")) return [String(node.value)];
    if (node.type === "TemplateLiteral") {
      const parts = node.expressions as unknown[];
      return (node.quasis as unknown[]).reduce<(string | null)[]>((texts, quasi, i) => {
        const before = join(texts, [templateElementText(quasi) ?? ""]);
        return i < parts.length ? join(before, textsOf(scope, parts[i], inner)) : before;
      }, [""]);
    }
    if (node.type === "BinaryExpression" && node.operator === "+") return join(textsOf(scope, node.left, inner), textsOf(scope, node.right, inner));
    if (node.type === "CallExpression" && scope.isClassHelper(node.callee as AstNode)) return classArguments(scope, node.arguments as unknown[], inner) ?? [null];
    return [null];
  });
}

/** Every string a value can be, or null when some state cannot be told. */
export function stringsOf(scope: StaticScope, value: unknown, path: Path = []): string[] | null {
  const texts = textsOf(scope, value, path);
  return texts.includes(null) ? null : (texts as string[]);
}

function classArguments(scope: StaticScope, args: readonly unknown[], path: Path): string[] | null {
  const out: string[] = [];
  for (const arg of args) {
    for (const node of branchesOf(scope, arg, path) ?? [null]) {
      const props = node?.type === "ObjectExpression" ? propsOf(scope, node, path) : undefined;
      const found =
        node === null ? null
        : props !== undefined ? props && props.map(([name]) => name)
        : node.type === "ArrayExpression" ? classArguments(scope, node.elements as unknown[], [...path, node])
        : stringsOf(scope, node, path);
      if (!found) return null;
      out.push(...found);
    }
  }
  return out;
}

/** Every property an object can have, with spreads and conditions opened. Null when one of them is unknown. */
export function propsOf(scope: StaticScope, value: unknown, path: Path = []): StaticProp[] | null {
  const out: StaticProp[] = [];
  for (const node of branchesOf(scope, value, path) ?? [null]) {
    if (node && isEmpty(node)) continue;
    if (node?.type !== "ObjectExpression") return null;
    for (const prop of node.properties as AstNode[]) {
      if (prop.type === "SpreadElement") {
        const nested = propsOf(scope, prop.argument, [...path, node]);
        if (!nested) return null;
        out.push(...nested);
        continue;
      }
      const name = objectPropertyKeyName(prop);
      if (name === null || prop.kind !== "init") return null;
      out.push([name, prop.value]);
    }
  }
  return out;
}

type Values = (AstNode | undefined)[] | null;

/** Every value an attribute can end up with, where the last one written wins. Undefined stands for no attribute, null for a spread that cannot be read and is reported where it stands. */
export function finalValues(scope: StaticScope, opening: AstNode, name: string): Values {
  const merge = (states: readonly Values[]): Values => (states.includes(null) ? null : [...new Set((states as NonNullable<Values>[]).flat())]);
  const spread = (from: StaticScope, before: Values, value: unknown, path: Path): Values =>
    merge(statesOf(from, value, path).map((node) => {
      if (isEmpty(node)) return before;
      if (node.type === "ObjectExpression") return apply(from, before, node.properties as AstNode[], [...path, node]);
      const helper = from.helperOf(node);
      return helper && merge(helper.results.map((result) => spread(helper.scope, before, result, [])));
    }));
  const apply = (from: StaticScope, before: Values, parts: readonly AstNode[], path: Path): Values => {
    let values = before;
    for (const part of parts) {
      if (part.type === "JSXSpreadAttribute" || part.type === "SpreadElement") {
        values = spread(from, values, part.argument, path);
        continue;
      }
      const isAttribute = part.type === "JSXAttribute";
      const key = isAttribute ? (part.name as AstNode).name : objectPropertyKeyName(part);
      if (key === null) values = null;
      if (key !== name) continue;
      const value = isAttribute && !part.value ? at("Literal", { value: true }) : (part.value as AstNode);
      const states = statesOf(from, value.type === "JSXExpressionContainer" ? value.expression : value);
      // The names of another file mean nothing here, so only plain values come along.
      values = from === scope ? states : states.map((node) => (isEmpty(node) || node.type === "Literal" ? node : UNREAD));
    }
    return values;
  };
  return apply(scope, [undefined], opening.attributes as AstNode[], []);
}
