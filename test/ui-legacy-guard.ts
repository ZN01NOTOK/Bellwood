import { posix } from "node:path";
import { parseSync, Visitor, type Node } from "oxc-parser";
import { lineNumberAt } from "./css-guard.ts";
import type { HigGuardHit } from "./ui-hig-guard.ts";

const APP = "src/web/App.tsx";
// Only these App imports belong exclusively to the desktop branches. Other paths to them still count.
const desktopEdges = new Set([
  "./components/Sidebar.tsx",
  "./components/SidebarFooter.tsx",
  "./components/SettingsDialog.tsx",
  "./ui/resizable.tsx",
]);

function runtimeImports(file: string, mod: ReturnType<typeof parseSync>["module"]): string[] {
  const imports = mod.staticImports
    .filter(({ entries }) => !entries.length || entries.some((entry) => !entry.isType))
    .map(({ moduleRequest }) => moduleRequest.value);
  for (const { entries } of mod.staticExports) {
    for (const entry of entries) if (!entry.isType && entry.moduleRequest) imports.push(entry.moduleRequest.value);
  }
  return imports
    .filter((path) => path.startsWith(".") && !(file === APP && desktopEdges.has(path)))
    .map((path) => posix.join(posix.dirname(file), path));
}

function mobileFiles(edges: Map<string, string[]>): Set<string> {
  const reachable = new Set([APP, ...[...edges.keys()].filter((path) => path.startsWith("src/web/mobile/"))]);
  for (const file of reachable) {
    for (const next of edges.get(file) ?? []) reachable.add(next);
  }
  return reachable;
}

const appearance = /(?:^|[\s:])(?:bg-|text-|font-|leading-|tracking-|border(?:-|\b)|rounded|ring-|shadow|outline-|opacity-|fill-|stroke-|decoration-|animate-|transition-|duration-|ease-)|#[\da-f]{6}\b|var\(--/i;
const interactive = /^(?:on(?:Click|DoubleClick|Key|Pointer|Mouse|Touch|Drag|Drop|Focus|Blur|Submit|Change|Input)|contentEditable|tabIndex)/;

function findings(file: string, source: string, program: ReturnType<typeof parseSync>["program"]) {
  const hits: Omit<HigGuardHit, "check">[] = [];
  let coveredUntil = 0;
  function record(kind: string, node: Node) {
    if (node.start < coveredUntil) return;
    coveredUntil = node.end;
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
      if (/(?:^|\.)(?:createElement|cloneElement|jsx|jsxs|jsxDEV)$/.test(callee)) record("factory", node);
    },
    ImportExpression(node) {
      if (node.source.type !== "Literal") record("dynamic-import", node);
    },
  }).visit(program);
  return hits;
}

export function legacyFindings(sources: Iterable<[string, string]>): HigGuardHit[] {
  const edges = new Map<string, string[]>();
  const hits: Omit<HigGuardHit, "check">[] = [];
  for (const [file, source] of sources) {
    const parsed = parseSync(file, source);
    if (parsed.errors.length) throw new Error(`${file}: ${parsed.errors[0]!.message}`);
    const dependencies = runtimeImports(file, parsed.module);
    for (const { moduleRequest } of parsed.module.dynamicImports) {
      const path = source.slice(moduleRequest.start, moduleRequest.end);
      if (/^["']\./.test(path)) dependencies.push(posix.join(posix.dirname(file), path.slice(1, -1)));
    }
    edges.set(file, dependencies);
    hits.push(...findings(file, source, parsed.program));
  }
  const mobile = mobileFiles(edges);
  return hits.map((hit) => ({ ...hit, check: `legacy-${mobile.has(hit.file) ? "mobile" : "desktop"}:${hit.detail}` }));
}
