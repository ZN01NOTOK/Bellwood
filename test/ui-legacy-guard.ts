import { posix } from "node:path";
import { Visitor, type Node, type parseSync } from "oxc-parser";
import { UI_PART_EXPORTS, UI_PARTS } from "../src/shared/ui-target.ts";
import { memberPropertyName, staticStringValue } from "./ast-guard.ts";
import { lineNumberAt } from "./css-guard.ts";
import { buildUiGraph, DESKTOP_ENTRY, drawsItself, isPartFile, NEXT_DIR, REACT_FACTORIES } from "./ui-graph.ts";
import type { HigGuardHit } from "./ui-hig-guard.ts";

const APP = "src/web/App.tsx";
// Only these App imports belong exclusively to the desktop branches. Other paths to them still count.
const desktopEdges = new Set([
  "./components/Sidebar.tsx",
  "./components/SidebarFooter.tsx",
  "./components/SettingsDialog.tsx",
  "./ui/resizable.tsx",
]);

function runtimeImports(file: string, mod: ReturnType<typeof parseSync>["module"], desktop: Set<string>): Set<string> {
  const imports = new Set<string>();
  for (const { entries, moduleRequest: { value } } of mod.staticImports) {
    if (entries.length && entries.every((entry) => entry.isType)) continue;
    if (!value.startsWith(".")) continue;
    const path = posix.join(posix.dirname(file), value);
    if (file === APP && desktopEdges.has(value)) desktop.add(path);
    else imports.add(path);
  }
  for (const { entries } of mod.staticExports) {
    for (const entry of entries) {
      const value = entry.moduleRequest?.value;
      if (!entry.isType && value?.startsWith(".")) imports.add(posix.join(posix.dirname(file), value));
    }
  }
  return imports;
}

function followImports(roots: Set<string>, edges: Map<string, Set<string>>) {
  for (const file of roots) {
    for (const next of edges.get(file) ?? []) roots.add(next);
  }
}

type Program = ReturnType<typeof parseSync>["program"];

/** The code of the target exports of a part file. Everything else in a file that also has old exports still counts as old. */
export function targetImplementations(file: string, program: Program, owners: typeof UI_PART_EXPORTS): Node[] {
  const key = (Object.keys(UI_PARTS) as (keyof typeof UI_PARTS)[]).find((part) => UI_PARTS[part] === file);
  const active = key && owners[key].target;
  if (!active?.length) return [];
  // A file without old exports holds nothing of the outgoing look, so its helpers belong to its target exports.
  if (!owners[key!].legacy?.length) return [program as unknown as Node];
  const implementations: Node[] = [];
  for (const statement of program.body) {
    if (statement.type !== "ExportNamedDeclaration") continue;
    const decl = statement.declaration;
    if (decl?.type === "FunctionDeclaration" && decl.id && active.includes(decl.id.name)) implementations.push(decl);
    if (decl?.type !== "VariableDeclaration" || decl.kind !== "const") continue;
    for (const { id, init } of decl.declarations) {
      if (id.type === "Identifier" && active.includes(id.name) && init) implementations.push(init);
    }
  }
  return implementations;
}

const appearance = /(?:^|[\s:])(?:bg-|text-|font-|leading-|tracking-|border(?:-|\b)|rounded|ring-|shadow|outline-|opacity-|fill-|stroke-|decoration-|animate-|transition-|duration-|ease-)|#[\da-f]{6}\b|var\(--/i;
const interactive = /^(?:on(?:Click|DoubleClick|Key|Pointer|Mouse|Touch|Drag|Drop|Focus|Blur|Submit|Change|Input)|contentEditable|tabIndex)/;

function findings(file: string, source: string, program: Program, module: ReturnType<typeof parseSync>["module"], owners: typeof UI_PART_EXPORTS, imports: Set<string>, desktop: Set<string>) {
  const hits: Omit<HigGuardHit, "check">[] = [];
  const targets = targetImplementations(file, program, owners);
  const factories = new Set(module.staticImports.flatMap(({ entries, moduleRequest }) =>
    /^react(?:\/|$)/.test(moduleRequest.value) ? entries.filter((e) => REACT_FACTORIES.has(e.importName.name ?? "")).map((e) => e.localName.value) : [],
  ));
  let unresolvedImport = false;
  let coveredUntil = 0;
  function record(kind: string, node: Node) {
    if (node.start < coveredUntil) return;
    coveredUntil = node.end;
    if (targets.some((target) => target.start <= node.start && node.end <= target.end)) return;
    const fragment = source.slice(node.start, node.end).replace(/\s+/g, " ");
    hits.push({ file, line: lineNumberAt(source, node.start), detail: `${kind}:${fragment}` });
  }
  const tags: string[] = [];
  new Visitor({
    JSXOpeningElement(node) {
      tags.push(source.slice(node.name.start, node.name.end));
    },
    "JSXOpeningElement:exit"() {
      tags.pop();
    },
    JSXSpreadAttribute(attr) {
      record("spread", attr);
    },
    JSXAttribute(attr) {
      const tag = tags.at(-1) ?? "";
      const name = attr.name.name;
      if (typeof name !== "string") return;
      if (name === "className" && attr.value?.type !== "Literal") record("dynamic-class", attr);
      else if (name === "style" || name === "dangerouslySetInnerHTML") record(name, attr);
      else if (/^[a-z]/.test(tag) && (interactive.test(name) || name === "role")) record(tag, attr);
    },
    Literal(node) {
      if (typeof node.value === "string" && appearance.test(node.value)) record("appearance", node);
    },
    TemplateLiteral(node) {
      if (node.quasis.some(({ value }) => appearance.test(value.raw))) record("appearance", node);
    },
    CallExpression(node) {
      const callee = source.slice(node.callee.start, node.callee.end);
      if (factories.has(callee) || /(?:^|\.)(?:createElement|cloneElement|jsx|jsxs|jsxDEV)$/.test(callee)) record("factory", node);
    },
    MemberExpression(node) {
      if (/^(?:innerHTML|outerHTML|insertAdjacentHTML|setHTMLUnsafe)$/.test(memberPropertyName(node) ?? "")) record("html", node);
    },
    ImportExpression(node) {
      const path = staticStringValue(node.source);
      if (path === null) unresolvedImport = true;
      if (path?.startsWith(".")) {
        const loaded = posix.join(posix.dirname(file), path);
        // The new desktop never runs on a phone, so what only it reaches is not the phone's either.
        (file === APP && loaded === DESKTOP_ENTRY ? desktop : imports).add(loaded);
      }
      if (node.source.type !== "Literal") record("dynamic-import", node);
    },
  }).visit(program);
  return { hits, unresolvedImport };
}

export function legacyFindings(sources: Iterable<[string, string]>, owners = UI_PART_EXPORTS): HigGuardHit[] {
  const edges = new Map<string, Set<string>>();
  const desktop = new Set<string>();
  const mobile = new Set([APP, "src/web/main.tsx", "src/web/sw.ts", "vite.config.ts"]);
  const unresolved = new Set<string>();
  const hits: Omit<HigGuardHit, "check">[] = [];
  const renderers: HigGuardHit[] = [];
  const graph = buildUiGraph(new Map(sources), owners);
  for (const parsed of graph.modules.values()) {
    const { file, source } = parsed;
    if (file.startsWith("src/web/mobile/")) mobile.add(file);
    const dependencies = runtimeImports(file, parsed.module, desktop);
    edges.set(file, dependencies);
    const found = findings(file, source, parsed.program as unknown as Program, parsed.module, owners, dependencies, desktop);
    if (found.unresolvedImport) unresolved.add(file);
    if (!file.startsWith("src/web/") || file.startsWith(NEXT_DIR)) continue;
    hits.push(...found.hits);
    // A new file that draws has to be a registered part or a view under next/.
    const drawing = isPartFile(file) ? null : drawsItself(graph, parsed);
    if (drawing) renderers.push({ file, check: "legacy-renders", line: lineNumberAt(source, drawing.start), detail: "draws outside UI_PARTS and next/" });
  }
  followImports(mobile, edges);
  if ([...unresolved].some((file) => mobile.has(file))) desktop.clear();
  else followImports(desktop, edges);
  return [...renderers, ...hits.map((hit): HigGuardHit => {
    const scope = mobile.has(hit.file) ? "mobile" : desktop.has(hit.file) ? "desktop" : "unknown";
    return { ...hit, check: `legacy-${scope}:${hit.detail}` };
  })];
}
