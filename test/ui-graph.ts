import { readdirSync, readFileSync } from "node:fs";
import { join, posix, relative, sep } from "node:path";
import { parseSync } from "oxc-parser";
import { LEGACY_UI_PARTS, UI_PART_EXPORTS, UI_PARTS, UI_PARTS_TO_BUILD } from "../src/shared/ui-target.ts";
import { AST_EXPRESSION_WRAPPERS, isAstNode, memberPropertyName, staticStringValue, unwrapExpression, type AstNode } from "./ast-guard.ts";

export const NEXT_DIR = "src/web/next/";
/** The one file that the app may load, and the only one that may load the areas. */
export const DESKTOP_ENTRY = `${NEXT_DIR}index.tsx`;
export const REACT_FACTORIES: ReadonlySet<string> = new Set(["createElement", "cloneElement", "createFactory", "lazy", "jsx", "jsxs", "jsxDEV"]);

const UI_PACKAGE = /^(?:@radix-ui\/|vaul$|lucide-react$|react-markdown$|react-resizable-panels$|react\/jsx-)/;
const LAYOUT_ONLY_REACT = new Set(["Fragment", "Suspense", "StrictMode"]);

type Parsed = ReturnType<typeof parseSync>;
type PartOwners = typeof UI_PART_EXPORTS;
type PartKey = keyof PartOwners;

export interface Binding {
  readonly from: string;
  /** Null stands for a namespace, and "default" for a default import. */
  readonly name: string | null;
}

export interface UiModule {
  readonly file: string;
  readonly source: string;
  readonly program: AstNode;
  readonly module: Parsed["module"];
  readonly imports: ReadonlyMap<string, Binding>;
  readonly exports: ReadonlyMap<string, Binding | { readonly local: string }>;
  readonly stars: readonly string[];
  readonly decls: ReadonlyMap<string, AstNode>;
}

export interface Origin {
  readonly file: string;
  readonly name: string;
  /** Set when the origin is a package, which this graph does not read. */
  readonly external?: true;
}

export interface UiGraph {
  readonly modules: ReadonlyMap<string, UiModule>;
  readonly files: ReadonlyMap<string, string>;
  readonly owners: PartOwners;
}

const isProduction = (path: string): boolean =>
  !/\.test\.tsx?$/.test(path) && !/(?:^|\/)(?:test|fake)-[^/]*$/.test(path) && !/fixture[^/]*$/.test(path) && !path.startsWith("src/web/bench/");

/** Reads the production web sources, the shared modules they use and the build entry. Everything under next/ is kept, whatever its type. */
export function readUiFiles(root: string): Map<string, string> {
  const files = new Map<string, string>();
  const read = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        read(full);
        continue;
      }
      const path = relative(root, full).split(sep).join("/");
      const kept = path.startsWith(NEXT_DIR) ? !/\.test\.tsx?$/.test(path) : /\.(?:tsx?|css)$/.test(path) && isProduction(path);
      if (kept) files.set(path, readFileSync(full, "utf8"));
    }
  };
  read(join(root, "src/web"));
  read(join(root, "src/shared"));
  files.set("vite.config.ts", readFileSync(join(root, "vite.config.ts"), "utf8"));
  return new Map([...files].sort(([a], [b]) => (a < b ? -1 : 1)));
}

export const resolveFrom = (file: string, request: string): string =>
  request.startsWith(".") ? posix.join(posix.dirname(file), request) : request;

function declarations(program: AstNode): Map<string, AstNode> {
  const decls = new Map<string, AstNode>();
  for (const statement of program.body as AstNode[]) {
    const decl = /^Export(?:Named|Default)Declaration$/.test(statement.type) ? statement.declaration : statement;
    if (!isAstNode(decl)) continue;
    if (decl.type === "VariableDeclaration") {
      for (const item of decl.declarations as AstNode[]) for (const name of patternNames(item.id)) decls.set(name, item);
    } else if (/^(?:Function|Class)Declaration$/.test(decl.type) && isAstNode(decl.id)) decls.set(decl.id.name as string, decl);
    else if (statement.type === "ExportDefaultDeclaration") decls.set("default", decl);
  }
  return decls;
}

/** Names that a binding pattern declares. */
export function patternNames(pattern: unknown): string[] {
  if (!isAstNode(pattern)) return [];
  if (pattern.type === "Identifier") return [pattern.name as string];
  if (pattern.type === "ObjectPattern") {
    return (pattern.properties as AstNode[]).flatMap((prop) => patternNames(prop.type === "RestElement" ? prop.argument : prop.value));
  }
  if (pattern.type === "ArrayPattern") return (pattern.elements as unknown[]).flatMap(patternNames);
  if (pattern.type === "AssignmentPattern") return patternNames(pattern.left);
  if (pattern.type === "RestElement") return patternNames(pattern.argument);
  return pattern.type === "TSParameterProperty" ? patternNames(pattern.parameter) : [];
}

export function parseUiModule(file: string, source: string): UiModule {
  const { program, module, errors } = parseSync(file, source);
  if (errors.length > 0) throw new Error(`${file}: ${errors[0]!.message}`);
  const imports = new Map<string, Binding>();
  const exports = new Map<string, Binding | { local: string }>();
  const stars: string[] = [];
  for (const { entries, moduleRequest } of module.staticImports) {
    const from = resolveFrom(file, moduleRequest.value);
    for (const { importName, localName, isType } of entries) {
      if (!isType) imports.set(localName.value, { from, name: importName.kind === "Name" ? importName.name! : importName.kind === "Default" ? "default" : null });
    }
  }
  for (const { entries } of module.staticExports) {
    for (const { exportName, importName, localName, moduleRequest, isType } of entries) {
      if (isType) continue;
      const from = moduleRequest && resolveFrom(file, moduleRequest.value);
      if (from && importName.kind === "AllButDefault") stars.push(from);
      else if (from) exports.set(exportName.name ?? "default", { from, name: importName.name ?? null });
      else {
        const local = localName.name ?? "default";
        exports.set(exportName.name ?? "default", imports.get(local) ?? { local });
      }
    }
  }
  const root = program as unknown as AstNode;
  return { file, source, program: root, module, imports, exports, stars, decls: declarations(root) };
}

export function buildUiGraph(files: ReadonlyMap<string, string>, owners: PartOwners = UI_PART_EXPORTS): UiGraph {
  const modules = new Map<string, UiModule>();
  for (const [file, source] of files) if (/\.tsx?$/.test(file)) modules.set(file, parseUiModule(file, source));
  return { modules, files, owners };
}

/** Follows re-exports to the declaration. Null means the graph cannot prove where the name comes from. */
export function originOf(graph: UiGraph, { from, name }: Binding, seen = new Set<string>()): Origin | null {
  // An asset is a URL string, and the vendor registry that src/shared reads is plain data.
  if (/^(?!src\/|\.|vite\.config)|^src\/vendors\/.*\.ts$|\.(?:svg|png|webp|woff2?)$/.test(from)) return { file: from, name: name ?? "*", external: true };
  const module = graph.modules.get(from);
  const key = `${from}#${name}`;
  if (!module || name === null || seen.has(key)) return null;
  seen.add(key);
  const target = module.exports.get(name);
  if (target && "local" in target) return module.decls.has(target.local) ? { file: from, name: target.local } : null;
  if (target) return originOf(graph, target, seen);
  for (const star of module.stars) {
    const origin = originOf(graph, { from: star, name }, seen);
    if (origin) return origin;
  }
  return null;
}

const PART_FILES = new Map<string, PartKey>(
  [UI_PARTS, UI_PARTS_TO_BUILD].flatMap((parts) => Object.entries<string>(parts).map(([key, file]): [string, PartKey] => [file, key as PartKey])),
);
const LEGACY_FILES: ReadonlySet<string> = new Set(Object.values(LEGACY_UI_PARTS));

export const isPartFile = (file: string): boolean => PART_FILES.has(file) || LEGACY_FILES.has(file);

/** How ui-target.ts classifies a name of a part file, or "local" for a name it does not list. */
export function partStatus(graph: UiGraph, { file, name }: Origin): "target" | "shared" | "legacy" | "pending" | "local" {
  if (LEGACY_FILES.has(file)) return "legacy";
  const owner = PART_FILES.has(file) ? graph.owners[PART_FILES.get(file)!] : {};
  return (["target", "shared", "legacy", "pending"] as const).find((status) => owner[status]?.includes(name)) ?? "local";
}

export const partKeyOf = (file: string): PartKey | undefined => PART_FILES.get(file);

/** The part to use instead, for error messages. */
export function partFileOf(graph: UiGraph, name: string): string | null {
  for (const [file, key] of PART_FILES) if (graph.owners[key].target?.includes(name) || graph.owners[key].pending?.includes(name)) return file;
  return null;
}

/** Visits runtime code only. Property names and types never count as references. Returning false skips what is inside a node. */
export function walkRuntime(node: unknown, visit: (node: AstNode) => void | false): void {
  if (Array.isArray(node)) {
    for (const item of node) walkRuntime(item, visit);
    return;
  }
  if (!isAstNode(node) || (node.type.startsWith("TS") && !AST_EXPRESSION_WRAPPERS.has(node.type))) return;
  if (visit(node) === false) return;
  for (const [key, value] of Object.entries(node)) {
    if (key === "typeAnnotation" || key === "typeArguments" || key === "typeParameters" || key === "returnType") continue;
    if (!node.computed && ((key === "property" && node.type === "MemberExpression") || (key === "key" && !node.shorthand))) continue;
    walkRuntime(value, visit);
  }
}

const drawsFromPackage = ({ file, name }: Origin, asTag: boolean): boolean =>
  UI_PACKAGE.test(file) ||
  (file === "react" && (REACT_FACTORIES.has(name) || (asTag && !LAYOUT_ONLY_REACT.has(name)))) ||
  (file === "react-dom" && name === "createPortal") ||
  (asTag && file !== "react" && !/Provider$/.test(name));

export interface Drawing {
  readonly file: string;
  readonly name: string;
  readonly what: string;
}

/** False for a tag name that stands for text or anything else that is not a component. */
export function isComponent(graph: UiGraph, { file, name, external }: Origin, depth = 0): boolean {
  const module = graph.modules.get(file);
  const decl = module?.decls.get(name);
  if (external || !decl || depth > 10) return external === true;
  if (decl.type !== "VariableDeclarator") return /^(?:Function|Class)Declaration$/.test(decl.type);
  const init = unwrapExpression(decl.init);
  if (init?.type === "Identifier") {
    const binding = module!.imports.get(init.name as string);
    const origin = binding ? originOf(graph, binding) : { file, name: init.name as string };
    return origin !== null && isComponent(graph, origin, depth + 1);
  }
  if (init?.type === "CallExpression") return staticStringValue((init.arguments as unknown[])[0]) === null;
  return init !== undefined && /^(?:Function|ArrowFunction)Expression$/.test(init.type);
}

interface Reach {
  /** A name taken from a file that is old as a whole, which no caller may trust. */
  readonly old: Drawing | null;
  readonly drawing: string | null;
  readonly next: readonly Origin[];
}

const reachCache = new WeakMap<UiModule, Map<string, Reach>>();

function reachOf(graph: UiGraph, module: UiModule, decl: string): Reach {
  const cache = reachCache.get(module) ?? new Map<string, Reach>();
  reachCache.set(module, cache);
  const known = cache.get(decl);
  if (known) return known;
  let drawing: string | null = null;
  let old: Drawing | null = null;
  const next: Origin[] = [];
  const follow = (name: string, asTag: boolean): void => {
    const binding = module.imports.get(name);
    if (!binding) {
      if (asTag && !isComponent(graph, { file: module.file, name })) drawing ??= `<${name}>`;
      else if (module.decls.has(name)) next.push({ file: module.file, name });
      return;
    }
    if (LEGACY_FILES.has(binding.from)) old ??= { file: binding.from, name, what: name };
    const origin = originOf(graph, binding);
    if (origin && asTag && !isComponent(graph, origin)) drawing ??= `<${name}>`;
    if (!origin) {
      if (binding.name !== null || asTag) drawing ??= `${name} from ${binding.from}`;
      else for (const [exported] of graph.modules.get(binding.from)?.exports ?? []) next.push({ file: binding.from, name: exported });
    } else if (!origin.external) next.push(origin);
    else if (drawsFromPackage(origin, asTag)) drawing ??= `${origin.name} from ${origin.file}`;
  };
  walkRuntime(module.decls.get(decl), (node) => {
    if (node.type === "JSXOpeningElement") {
      let tag = node.name as AstNode;
      const provider = tag.type === "JSXMemberExpression" && (tag.property as AstNode).name === "Provider";
      while (tag.type === "JSXMemberExpression") tag = tag.object as AstNode;
      if (/^[a-z]/.test(tag.name as string)) drawing ??= `<${tag.name as string}>`;
      else if (!provider) follow(tag.name as string, true);
    } else if (node.type === "Identifier") follow(node.name as string, false);
    else if (node.type === "ImportExpression") {
      const path = staticStringValue(node.source);
      const target = path === null ? undefined : graph.modules.get(resolveFrom(module.file, path));
      if (target) for (const [name, item] of target.exports) next.push("local" in item ? { file: target.file, name: item.local } : (originOf(graph, item) ?? { file: item.from, name }));
      else if (path === null || path.startsWith(".")) drawing ??= "an import that cannot be resolved";
    } else if (REACT_FACTORIES.has(memberPropertyName(node) ?? "") && (node.object as AstNode).name !== "document") drawing ??= memberPropertyName(node);
    else if (node.type === "Literal" && node.value === "$$typeof") drawing ??= "$$typeof";
    if (node.type === "Property" && isAstNode(node.key) && node.key.name === "$$typeof") drawing ??= "$$typeof";
  });
  const reach = { drawing, old, next };
  cache.set(decl, reach);
  return reach;
}

/** The first thing a file puts on screen itself, or null for data, hooks and providers. */
export function drawsItself(graph: UiGraph, module: UiModule): AstNode | null {
  let found: AstNode | null = null;
  const draws = (name: string, asTag: boolean): boolean => {
    const binding = module.imports.get(name);
    const origin = binding ? originOf(graph, binding) : module.decls.has(name) ? { file: module.file, name } : null;
    if (origin?.external) return drawsFromPackage(origin, asTag);
    if (!asTag) return false;
    return !origin || drawnBy(graph, origin) !== null;
  };
  walkRuntime(module.program, (node) => {
    if (found) return;
    if (node.type === "JSXOpeningElement") {
      let tag = node.name as AstNode;
      const provider = tag.type === "JSXMemberExpression" && (tag.property as AstNode).name === "Provider";
      while (tag.type === "JSXMemberExpression") tag = tag.object as AstNode;
      if (!provider && (/^[a-z]/.test(tag.name as string) || draws(tag.name as string, true))) found = node;
    } else if (node.type === "CallExpression") {
      const callee = unwrapExpression(node.callee);
      const member = memberPropertyName(callee);
      const factory = member !== null && REACT_FACTORIES.has(member) && ((callee!.object as AstNode).name !== "document");
      if (factory || (callee?.type === "Identifier" && draws(callee.name as string, false))) found = node;
    }
  });
  return found;
}

/** The first thing a name draws, directly or through what it uses. Names that `trust` accepts may draw, but what they use is still followed. */
export function drawnBy(graph: UiGraph, start: Origin, trust: (origin: Origin) => boolean = () => false): Drawing | null {
  if (start.external) return drawsFromPackage(start, false) ? { ...start, what: start.name } : null;
  const queue = [start];
  const seen = new Set([`${start.file}#${start.name}`]);
  for (const origin of queue) {
    const module = graph.modules.get(origin.file);
    if (!module) return { ...origin, what: "a file outside the web sources" };
    const { drawing, old, next } = reachOf(graph, module, origin.name);
    if (old) return old;
    if (drawing !== null && !trust(origin)) return { file: origin.file, name: origin.name, what: drawing };
    for (const item of next) {
      const key = `${item.file}#${item.name}`;
      if (seen.has(key)) continue;
      seen.add(key);
      queue.push(item);
    }
  }
  return null;
}
