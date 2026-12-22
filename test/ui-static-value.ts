import { objectPropertyKeyName, templateElementText, isAstNode, memberPropertyName, unwrapExpression, type AstNode } from "./ast-guard.ts";
import { patternNames, walkRuntime, type UiModule } from "./ui-graph.ts";

const MAX_BRANCHES = 256;

/** What a file's names stand for. A name that is declared twice, reassigned or written to stays unknown. */
export interface StaticScope {
  readonly consts: ReadonlyMap<string, AstNode>;
  /** Functions written as statements, under the same conditions. */
  readonly functions: ReadonlyMap<string, AstNode>;
  /** How many times each name is bound in the file, imports included. */
  readonly bindings: ReadonlyMap<string, number>;
  /** True for a call whose arguments are class names. */
  readonly isClassHelper: (callee: AstNode) => boolean;
}

export type StaticProp = readonly [name: string, value: unknown];

export function staticScope(module: UiModule, isClassHelper: StaticScope["isClassHelper"]): StaticScope {
  const consts = new Map<string, AstNode>();
  const functions = new Map<string, AstNode>();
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
      if (node.type === "FunctionDeclaration" && isAstNode(node.id)) functions.set(node.id.name as string, node);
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
  for (const known of [consts, functions]) for (const name of [...known.keys()]) if (written.has(name) || bindings.get(name) !== 1) known.delete(name);
  return { consts, functions, bindings, isClassHelper };
}

/** The function behind a declaration or a value, through memo(). */
export function functionOf(decl: AstNode): AstNode | null {
  let node = unwrapExpression(decl.type === "VariableDeclarator" ? decl.init : decl);
  if (node?.type === "CallExpression" && unwrapExpression(node.callee)?.name === "memo") node = unwrapExpression((node.arguments as unknown[])[0]);
  return node && /^(?:FunctionDeclaration|FunctionExpression|ArrowFunctionExpression)$/.test(node.type) ? node : null;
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
    walkRuntime(scope.consts.get(node.name as string) ?? scope.functions.get(node.name as string), visit);
  };
  walkRuntime(value, visit);
  return tags;
}

/** Every expression a value can be, with constants followed. Null means it cannot be told from the source. */
export function branchesOf(scope: StaticScope, value: unknown, depth = 0): AstNode[] | null {
  const node = unwrapExpression(value);
  if (!node || depth > 20) return null;
  const all = (...parts: unknown[]): AstNode[] | null => {
    const lists = parts.map((part) => branchesOf(scope, part, depth + 1));
    return lists.includes(null) ? null : (lists as AstNode[][]).flat();
  };
  if (node.type === "ConditionalExpression") return all(node.consequent, node.alternate);
  if (node.type === "LogicalExpression") {
    const right = all(node.right);
    if (node.operator === "&&") return right && [{ type: "Literal", value: false, start: node.start, end: node.end }, ...right];
    return right && all(node.left, node.right);
  }
  if (node.type === "Identifier") {
    if (node.name === "undefined") return [node];
    const init = scope.consts.get(node.name as string);
    return init ? branchesOf(scope, init, depth + 1) : null;
  }
  if (node.type === "MemberExpression") {
    const key = memberPropertyName(node);
    const values: AstNode[] = [];
    for (const object of branchesOf(scope, node.object, depth + 1) ?? [null]) {
      if (object?.type !== "ObjectExpression") return null;
      const props = propsOf(scope, object, depth + 1);
      const picked = props?.filter(([name]) => key === null || name === key);
      if (!picked || (key !== null && picked.length === 0)) return null;
      for (const [, item] of picked) {
        const found = branchesOf(scope, item, depth + 1);
        if (!found) return null;
        values.push(...found);
      }
    }
    return values;
  }
  return [node];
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
  return callee?.type === "Identifier" ? callee.name === "Boolean" && !scope.bindings.has("Boolean") : BOOLEAN_METHODS.test((callee && memberPropertyName(callee)) ?? "");
}

/** Every string a value can be. An absent value counts as an empty string. */
export function stringsOf(scope: StaticScope, value: unknown, depth = 0): string[] | null {
  const nodes = branchesOf(scope, value, depth);
  if (!nodes) return null;
  const join = (left: string[], right: string[] | null): string[] | null =>
    right && left.length * right.length <= MAX_BRANCHES ? left.flatMap((a) => right.map((b) => a + b)) : null;
  const out: string[] = [];
  for (const node of nodes) {
    let found: string[] | null = null;
    if (isEmpty(node)) found = [""];
    else if (node.type === "Literal" && (typeof node.value === "string" || typeof node.value === "number")) found = [String(node.value)];
    else if (node.type === "TemplateLiteral") {
      found = [""];
      (node.quasis as unknown[]).forEach((quasi, i) => {
        found = found && join(found, [templateElementText(quasi) ?? ""]);
        const part = (node.expressions as unknown[])[i];
        if (part && found) found = join(found, stringsOf(scope, part, depth + 1));
      });
    } else if (node.type === "BinaryExpression" && node.operator === "+") {
      const left = stringsOf(scope, node.left, depth + 1);
      found = left && join(left, stringsOf(scope, node.right, depth + 1));
    } else if (node.type === "CallExpression" && scope.isClassHelper(node.callee as AstNode)) {
      found = classArguments(scope, node.arguments as unknown[], depth + 1);
    }
    if (!found) return null;
    out.push(...found);
  }
  return out;
}

function classArguments(scope: StaticScope, args: readonly unknown[], depth: number): string[] | null {
  const out: string[] = [];
  for (const arg of args) {
    for (const node of branchesOf(scope, arg, depth) ?? [null]) {
      const props = node?.type === "ObjectExpression" ? propsOf(scope, node, depth) : undefined;
      const found =
        node === null ? null
        : props !== undefined ? props && props.map(([name]) => name)
        : node.type === "ArrayExpression" ? classArguments(scope, node.elements as unknown[], depth + 1)
        : stringsOf(scope, node, depth + 1);
      if (!found) return null;
      out.push(...found);
    }
  }
  return out;
}

/** Every property an object can have, with spreads and conditions opened. Null when one of them is unknown. */
export function propsOf(scope: StaticScope, value: unknown, depth = 0): StaticProp[] | null {
  const out: StaticProp[] = [];
  for (const node of branchesOf(scope, value, depth) ?? [null]) {
    if (node && isEmpty(node)) continue;
    if (node?.type !== "ObjectExpression") return null;
    for (const prop of node.properties as AstNode[]) {
      if (prop.type === "SpreadElement") {
        const nested = propsOf(scope, prop.argument, depth + 1);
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

/** Every value an attribute can end up with, where the last one written wins. Undefined stands for no attribute, null for a spread that cannot be read. */
export function finalValues(scope: StaticScope, opening: AstNode, name: string): (AstNode | undefined)[] | null {
  type Values = (AstNode | undefined)[] | null;
  const apply = (before: Values, parts: readonly AstNode[], depth: number): Values => {
    let values = before;
    for (const part of parts) {
      if (part.type === "JSXSpreadAttribute" || part.type === "SpreadElement") {
        const states = (branchesOf(scope, part.argument, depth) ?? [null]).map((node): Values => (node && isEmpty(node) ? values : node?.type === "ObjectExpression" ? apply(values, node.properties as AstNode[], depth + 1) : null));
        values = states.includes(null) ? null : [...new Set((states as (AstNode | undefined)[][]).flat())];
        continue;
      }
      const isAttribute = part.type === "JSXAttribute";
      const key = isAttribute ? (part.name as AstNode).name : objectPropertyKeyName(part);
      if (key === null) values = null;
      if (key !== name) continue;
      const value = isAttribute && !part.value ? { type: "Literal", value: true, start: part.start, end: part.end } : (part.value as AstNode);
      const written = value.type === "JSXExpressionContainer" ? (value.expression as AstNode) : value;
      values = branchesOf(scope, written) ?? [written];
    }
    return values;
  };
  return apply([undefined], opening.attributes as AstNode[], 0);
}
