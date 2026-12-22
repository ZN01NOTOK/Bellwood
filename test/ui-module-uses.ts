import { AST_EXPRESSION_WRAPPERS, isAstNode, memberPropertyName, objectPropertyKeyName, staticStringValue, type AstNode } from "./ast-guard.ts";
import { originOf, resolveFrom, walkRuntime, type Binding, type Origin, type UiGraph, type UiModule } from "./ui-graph.ts";

/** One name that code takes from another file. A null name means that the whole module is handed on. */
export interface NameUse extends Binding {
  readonly at: AstNode;
}

interface Index {
  readonly parents: ReadonlyMap<AstNode, AstNode>;
  /** Where each local name is used at run time, in source order. */
  readonly references: ReadonlyMap<string, readonly AstNode[]>;
}

interface Reader extends Index {
  readonly graph: UiGraph;
  readonly module: UiModule;
  readonly seen: Set<AstNode>;
}

const indexes = new WeakMap<UiModule, Index>();

/** The parents and the uses of names in one file, read once. */
export function indexOf(module: UiModule): Index {
  const known = indexes.get(module);
  if (known) return known;
  const parents = new Map<AstNode, AstNode>();
  const link = (node: AstNode): void => {
    for (const value of Object.values(node).flat()) {
      if (!isAstNode(value)) continue;
      parents.set(value, node);
      link(value);
    }
  };
  link(module.program);
  const references = new Map<string, AstNode[]>();
  walkRuntime(module.program, (node) => {
    if (node.type === "JSXClosingElement") return false;
    if (node.type !== "Identifier" && node.type !== "JSXIdentifier") return;
    const parent = parents.get(node);
    if (/^Import\w*Specifier$/.test(parent?.type ?? "") || (parent?.type === "VariableDeclarator" && parent.id === node)) return;
    if (node.type === "JSXIdentifier" && !((parent?.type === "JSXOpeningElement" && parent.name === node) || (parent?.type === "JSXMemberExpression" && parent.object === node))) return;
    const found = references.get(node.name as string);
    if (found) found.push(node);
    else references.set(node.name as string, [node]);
  });
  const index = { parents, references };
  indexes.set(module, index);
  return index;
}

const inside = (root: AstNode, node: AstNode): boolean => root.start <= node.start && node.end <= root.end;

/** The file behind a name that stands for a whole module, such as `export * as ui from "./button.tsx"`. */
function namespaceOf(graph: UiGraph, { from, name }: Binding, seen = new Set<string>()): string | null {
  if (name === null) return from;
  const key = `${from}#${name}`;
  const module = graph.modules.get(from);
  if (!module || seen.has(key)) return null;
  seen.add(key);
  const target = module.exports.get(name);
  if (target) return "local" in target ? null : namespaceOf(graph, target, seen);
  for (const star of module.stars) {
    const found = namespaceOf(graph, { from: star, name }, seen);
    if (found !== null) return found;
  }
  return null;
}

const referencesTo = (reader: Reader, root: AstNode, name: string): AstNode[] => (reader.references.get(name) ?? []).filter((node) => inside(root, node));

const namesFrom = (reader: Reader, from: string, name: string, at: AstNode): NameUse[] => {
  const inner = namespaceOf(reader.graph, { from, name });
  return inner === null ? [{ from, name, at }] : membersOf(reader, at, inner);
};

/** What a pattern takes from a module. */
function patternUses(reader: Reader, pattern: unknown, from: string, scope: AstNode): NameUse[] {
  if (!isAstNode(pattern)) return [];
  if (pattern.type === "Identifier") return referencesTo(reader, scope, pattern.name as string).filter((node) => node !== pattern).flatMap((node) => membersOf(reader, node, from));
  if (pattern.type !== "ObjectPattern") return [{ from, name: null, at: pattern }];
  return (pattern.properties as AstNode[]).flatMap((prop) => {
    const name = objectPropertyKeyName(prop);
    if (name === null) return [{ from, name: null, at: prop }];
    const inner = namespaceOf(reader.graph, { from, name });
    return inner === null ? [{ from, name, at: prop }] : patternUses(reader, prop.value, inner, scope);
  });
}

/** What happens to an expression that holds a module, or a promise of one. Anything that cannot be followed hands on the whole module. */
function membersOf(reader: Reader, value: AstNode, from: string): NameUse[] {
  const whole: NameUse[] = [{ from, name: null, at: value }];
  if (reader.seen.has(value)) return [];
  reader.seen.add(value);
  let node = value;
  let parent = reader.parents.get(node);
  while (parent && (AST_EXPRESSION_WRAPPERS.has(parent.type) || parent.type === "AwaitExpression")) [node, parent] = [parent, reader.parents.get(parent)];
  if (!parent) return whole;
  if (parent.type === "JSXMemberExpression" && parent.object === node) return namesFrom(reader, from, (parent.property as AstNode).name as string, parent);
  if (parent.type === "MemberExpression" && parent.object === node) {
    const name = memberPropertyName(parent);
    const call = reader.parents.get(parent);
    if (name === "then" && call?.type === "CallExpression" && call.callee === parent) {
      const done = (call.arguments as unknown[])[0];
      return isAstNode(done) && /Function/.test(done.type) ? patternUses(reader, (done.params as unknown[])[0], from, done) : whole;
    }
    return name === null ? whole : namesFrom(reader, from, name, parent);
  }
  if (parent.type === "VariableDeclarator" && parent.init === node) return patternUses(reader, parent.id, from, reader.module.program);
  // Whoever takes the name from this file is checked there.
  if (parent.type === "ExportSpecifier" || parent.type === "ExpressionStatement" || (parent.type === "UnaryExpression" && parent.operator === "void")) return [];
  const call = parent.type === "ArrowFunctionExpression" && parent.body === node ? reader.parents.get(parent) : undefined;
  const callee = call?.type === "CallExpression" ? (call.callee as AstNode) : undefined;
  if (callee && (callee.name === "lazy" || memberPropertyName(callee) === "lazy")) return namesFrom(reader, from, "default", value);
  return whole;
}

/** Every name that a file, or one part of it, takes from other files at run time. Namespaces and code loaded on demand are followed to the members in use. */
export function namesTaken(graph: UiGraph, module: UiModule, root: AstNode = module.program): NameUse[] {
  const reader: Reader = { graph, module, ...indexOf(module), seen: new Set() };
  const uses: NameUse[] = [];
  for (const [local, binding] of module.imports) {
    const inner = namespaceOf(graph, binding);
    for (const node of referencesTo(reader, root, local)) uses.push(...(inner === null ? [{ ...binding, at: node }] : membersOf(reader, node, inner)));
  }
  walkRuntime(root, (node) => {
    const path = node.type === "ImportExpression" ? staticStringValue(node.source) : null;
    if (path?.startsWith(".")) uses.push(...membersOf(reader, node, resolveFrom(module.file, path)));
  });
  return uses;
}

function exportedNames(graph: UiGraph, from: string, seen = new Set<string>()): string[] {
  const module = graph.modules.get(from);
  if (!module || seen.has(from)) return [];
  seen.add(from);
  return [...module.exports.keys(), ...module.stars.flatMap((star) => exportedNames(graph, star, seen).filter((name) => name !== "default"))];
}

/** The declarations that a use can reach. A whole module reaches everything it exports. */
export function originsOf(graph: UiGraph, use: Binding, seen = new Set<string>()): Origin[] {
  const names = use.name === null ? exportedNames(graph, use.from) : [use.name];
  return names.flatMap((name) => {
    const inner = namespaceOf(graph, { from: use.from, name });
    if (inner !== null) return seen.has(inner) ? [] : originsOf(graph, { from: inner, name: null }, new Set([...seen, inner]));
    return originOf(graph, { from: use.from, name }) ?? [];
  });
}
