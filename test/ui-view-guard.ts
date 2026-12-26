import { posix } from "node:path";
import { UI_AREAS, UI_PARTS, UI_PARTS_TO_BUILD, type UiScreen } from "../src/shared/ui-target.ts";
import { isAstNode, memberPropertyName, objectPropertyKeyName, staticStringValue, unwrapExpression, type AstNode } from "./ast-guard.ts";
import { areaCssIssues } from "./ui-area-css.ts";
import {
  buildUiGraph, DESKTOP_ENTRY, drawnBy, isComponent, isPartFile, NEXT_DIR, originOf, partFileOf, partKeyOf, partStatus, patternNames, resolveFrom, walkRuntime,
  type Origin, type UiGraph, type UiModule,
} from "./ui-graph.ts";
import { indexOf, namesTaken, originsOf } from "./ui-module-uses.ts";
import { contentOf, settingsRowIssue, shown } from "./ui-settings-row-guard.ts";
import { branchesOf, finalValues, functionOf, propsOf, resultsOf, staticScope, stringsOf, UNREAD, type SpreadHelper, type StaticProp, type StaticScope } from "./ui-static-value.ts";

export const VIEW_RULES = [
  "file", "registry", "alias", "import", "area", "entry", "test-code", "outgoing", "part", "look", "loader", "dom", "tag", "event", "attribute",
  "class", "spread", "trigger", "settings-row", "css-parse", "css-selector", "css-property", "css-value",
] as const;
type ViewRule = (typeof VIEW_RULES)[number];

export interface ViewIssue {
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly rule: ViewRule;
  readonly detail: string;
}

type Area = keyof typeof UI_AREAS;
type Report = (at: AstNode | number, rule: ViewRule, detail: string) => void;

const APP = "src/web/App.tsx";
const CLASS_HELPER = "src/web/lib/utils.ts";
const LOGIC_PACKAGES = /^(?:react|zustand(?:\/.+)?|@tanstack\/react-(?:query|virtual)|lru-cache)$/;
const REACT_NAMES = /^(?:use(?:[A-Z]\w*)?|memo|Fragment|Suspense|createContext|startTransition)$/;
const ENTRY_REACT_NAMES = /^(?:lazy|Component)$/;

/** Parts that show something and take no press, so a button may hold them. */
const PASSIVE_PARTS: ReadonlySet<ReturnType<typeof partKeyOf>> = new Set(["icon", "vendorMark", "status", "loader", "badge"] as const);

const TAGS = new Set([
  "div", "section", "article", "header", "footer", "main", "nav", "aside", "ul", "ol", "li", "dl", "dt", "dd", "p", "span",
  "h1", "h2", "h3", "h4", "h5", "h6", "br", "time", "figure", "figcaption",
]);
const ATTRIBUTES = /^(?:key|ref|id|className|role|hidden|inert|dir|lang|title|dateTime|aria-[a-z]+)$/;
const ROLES = new Set(["log", "group"]);
const RAW_EVENT = /^(?:on(?:Click|DoubleClick|AuxClick|ContextMenu|Key|Pointer|Mouse|Touch|Drag|Drop|Focus|Blur|Submit|Change$|Input|BeforeInput|Wheel)|contentEditable$|tabIndex$)/;
const DOM_WRITES = new Set([
  "innerHTML", "outerHTML", "insertAdjacentHTML", "insertAdjacentElement", "createElement", "createElementNS", "cloneElement", "style", "classList",
  "className", "cssText", "insertRule", "adoptedStyleSheets", "setAttribute", "setAttributeNS", "toggleAttribute", "appendChild", "insertBefore",
  "replaceChildren", "attachShadow", "setHTMLUnsafe", "setHTML", "addEventListener", "$$typeof",
]);
const PART_FOR_TAG: Readonly<Record<string, string>> = {
  button: "TargetButton", a: "TargetButton", input: "TargetInput", textarea: "TargetTextarea", select: "TargetSelect", svg: "StateMark", img: "TargetImage",
  dialog: "TargetWindow", pre: "TargetCodeBlock", code: "TargetProse", table: "TargetProse", form: "FormDialog", label: "TargetField", details: "TargetCollapsible",
};

const SIZE = "(?:0|[01234]\\.5|\\d+)";
const SPAN = "(?:full|auto|fit|min|max|none|screen|dvh|dvw|0|\\d+\\/\\d+)";
const LAYOUT_CLASS = new RegExp(
  `^(?:(?:(?:max-)?(?:sm|md|lg|xl|2xl)|@(?:max-)?(?:3xs|2xs|xs|sm|md|lg|xl|[2-7]xl)|first|last|empty|rtl|ltr|pointer-coarse|pointer-fine|portrait|landscape):)*(?:${[
    "flex|inline-flex|grid|inline-grid|block|inline-block|inline|contents|hidden|flow-root|isolate|@container",
    "flex-(?:row|col|row-reverse|col-reverse|wrap|nowrap|1|auto|initial|none)|(?:grow|shrink)(?:-0)?",
    `basis-(?:${SIZE}|${SPAN})|order-(?:\\d+|first|last|none)`,
    "grid-(?:cols|rows)-(?:\\d+|none|subgrid)|(?:col|row)-(?:auto|span-(?:\\d+|full)|(?:start|end)-\\d+)|auto-(?:cols|rows)-(?:auto|min|max|fr)|grid-flow-(?:row|col|dense)",
    `gap(?:-[xy])?-${SIZE}|p[xytrblse]?-${SIZE}|m[xytrblse]?-(?:auto|${SIZE})`,
    `(?:w|h|size|min-w|min-h|max-w|max-h)-${SPAN}`,
    "(?:items|justify|content|self|place-items|place-content|place-self|justify-items|justify-self)-(?:start|end|center|between|around|evenly|stretch|baseline|auto|normal)",
    "overflow(?:-[xy])?-(?:auto|hidden|clip|visible|scroll)|overscroll(?:-[xy])?-(?:auto|contain|none)",
    `static|relative|absolute|sticky|fixed|(?:inset|inset-x|inset-y|top|right|bottom|left|start|end)-(?:auto|full|1\\/2|${SIZE})|z-\\d+`,
    "text-(?:left|right|center|start|end|wrap|nowrap|balance|pretty|ellipsis)|truncate|line-clamp-(?:\\d+|none)|tabular-nums",
    "whitespace-(?:normal|nowrap|pre|pre-line|pre-wrap|break-spaces)|break-(?:normal|words|all|keep)|wrap-(?:break-word|anywhere|normal)|(?:not-)?sr-only",
  ].join("|")})$`,
);

interface Screens {
  readonly list: readonly UiScreen[];
  readonly classes: ReadonlySet<string>;
  /** Classes that layout.css takes off the screen. */
  readonly hidden: ReadonlySet<string>;
}

interface Tag {
  readonly kind: "layout" | "part" | "view" | "provider";
  readonly name: string;
  readonly status: "target" | "shared" | null;
  readonly part?: ReturnType<typeof partKeyOf>;
}

interface View {
  readonly graph: UiGraph;
  readonly module: UiModule;
  /** Null for the files of the desktop entry itself. */
  readonly area: Area | null;
  readonly screens: ReadonlyMap<Area, Screens>;
  readonly scope: StaticScope;
  readonly report: Report;
}

const areaOf = (file: string): Area | null =>
  (Object.keys(UI_AREAS) as Area[]).find((area) => file.startsWith(`${UI_AREAS[area].dir}/`)) ?? null;

function reporter(issues: ViewIssue[], file: string, source: string): Report {
  return (at, rule, detail) => {
    const before = source.slice(0, typeof at === "number" ? at : at.start).split("\n");
    issues.push({ file, line: before.length, column: before.at(-1)!.length + 1, rule, detail });
  };
}

export const formatViewIssue = ({ file, line, column, rule, detail }: ViewIssue): string => `${file}:${line}:${column} [${rule}] ${detail}`;

const takePart = (graph: UiGraph, name: string): string => {
  const file = partFileOf(graph, name);
  return file ? `take ${name} from ${file}` : "take the part from UI_PARTS";
};

function contains(node: AstNode, matches: (item: AstNode) => boolean): boolean {
  let found = false;
  walkRuntime(node, (item) => {
    found ||= matches(item);
  });
  return found;
}

const hasJsx = (node: AstNode): boolean => contains(node, ({ type }) => type === "JSXElement" || type === "JSXFragment");

function readScreens(graph: UiGraph, area: Area, report: Report): UiScreen[] {
  const module = graph.modules.get(`${UI_AREAS[area].dir}/screens.ts`);
  const list = unwrapExpression(module?.decls.get("screens")?.init);
  if (!module || list?.type !== "ArrayExpression" || module.imports.size > 0 || module.decls.size !== 1 || !module.exports.has("screens")) {
    report(0, "registry", "screens.ts only exports the screens list");
    return [];
  }
  const seen = new Set<string>();
  const screens: UiScreen[] = [];
  for (const item of list.elements as (AstNode | null)[]) {
    const props = item?.type === "ObjectExpression" ? (item.properties as AstNode[]) : [];
    const read = (key: string) => staticStringValue(props.find((prop) => objectPropertyKeyName(prop) === key)?.value);
    const file = read("file");
    const name = read("name");
    if (props.length !== 2 || file === null || name === null) {
      report(item ?? list, "registry", "an entry is { file, name } in plain strings");
      continue;
    }
    const target = graph.modules.get(posix.join(UI_AREAS[area].dir, file));
    const direct = target?.exports.get(name);
    const decl = direct && "local" in direct && direct.local === name ? target!.decls.get(name) : undefined;
    const isPart = partFileOf(graph, name) !== null || /^Target[A-Z]/.test(name);
    const problem =
      posix.normalize(file) !== file || /^(?:\.|\/)|\\/.test(file) || !file.endsWith(".tsx") ? "is not a plain path to a .tsx file of this area"
      : seen.has(name) ? "is listed twice"
      : isPart ? "is the name of a part, which belongs to UI_PARTS"
      : !decl || !functionOf(decl) || !hasJsx(decl) ? "is not a view that this file declares and exports by name"
      : null;
    if (problem) report(item!, "registry", `${file} ${name} ${problem}`);
    else screens.push({ file, name });
    seen.add(name);
  }
  return screens;
}

const isRegistered = (view: View, { file, name }: Origin): boolean => {
  const area = areaOf(file);
  return area !== null && view.screens.get(area)!.list.some((screen) => screen.name === name && `${UI_AREAS[area].dir}/${screen.file}` === file);
};

/** Says why a runtime import is not allowed, or null. */
function importIssue(view: View, from: string, name: string | null): string | null {
  const { graph, area } = view;
  if (name === null) return `import names from ${from}, not a namespace`;
  const direct = graph.modules.get(from);
  if (!direct) {
    if (!LOGIC_PACKAGES.test(from)) return `${from} is not available to views; ${takePart(graph, "")}`;
    const allowed = from !== "react" || REACT_NAMES.test(name) || (area === null && ENTRY_REACT_NAMES.test(name));
    return allowed ? null : `${name} from react can draw outside the registered parts`;
  }
  const origin = originOf(graph, { from, name });
  if (!origin) return `cannot follow ${name} from ${from} to its declaration`;
  if (isPartFile(origin.file)) {
    const status = partStatus(graph, origin);
    if (from !== origin.file) return `${name} is a part, so import it from ${origin.file}`;
    return status === "target" || status === "shared" ? null : `${name} is ${status === "local" ? "not registered" : status} in ${from}`;
  }
  if (from.startsWith(NEXT_DIR)) return null;
  const drawing = drawnBy(graph, origin);
  return drawing ? `${name} draws ${drawing.what} in ${drawing.file}; take the part from UI_PARTS` : null;
}

function checkImports(view: View): void {
  const { module, area, report } = view;
  const crosses = (from: string): boolean => {
    if (!from.startsWith(NEXT_DIR)) return false;
    const other = areaOf(from);
    return area === null ? other !== null && from !== `${UI_AREAS[other].dir}/index.tsx` : other !== area && (other === null || from !== `${UI_AREAS[other].dir}/index.tsx`);
  };
  const css = area && `${UI_AREAS[area].dir}/layout.css`;
  for (const { entries, moduleRequest, start } of module.module.staticImports) {
    const from = resolveFrom(module.file, moduleRequest.value);
    if (/^import\s+type\b/.test(module.source.slice(start))) continue;
    if (crosses(from)) report(start, "area", `${from} belongs to another area; use what its index.tsx exports`);
    if (entries.length === 0 && !(css && from === css && module.file === `${UI_AREAS[area].dir}/index.tsx`)) {
      report(start, "import", `${moduleRequest.value} is loaded only for its effects`);
    }
    for (const { importName, localName, isType } of entries) {
      const name = importName.kind === "Name" ? importName.name! : importName.kind === "Default" ? "default" : null;
      const issue = isType ? "use import type, which loads nothing" : importIssue(view, from, name);
      if (issue) report(localName.start, "import", issue);
    }
  }
  for (const { entries } of module.module.staticExports) {
    for (const { moduleRequest, importName, exportName, isType, start } of entries) {
      if (isType || !moduleRequest) continue;
      const from = resolveFrom(module.file, moduleRequest.value);
      if (crosses(from)) report(start, "area", `${from} belongs to another area; use what its index.tsx exports`);
      const issue = importName.kind === "Name" ? importIssue(view, from, importName.name!) : `re-export names from ${from}, not everything`;
      if (issue) report(start, "import", issue);
      else if (importName.name !== exportName.name) report(start, "alias", `${importName.name} keeps its name when it is exported again`);
    }
  }
}

function resolveTag(view: View, tag: AstNode): Tag | null {
  const { graph, module, scope, area } = view;
  if (tag.type === "JSXMemberExpression") {
    const object = tag.object as AstNode;
    if (object.type !== "JSXIdentifier" || (tag.property as AstNode).name !== "Provider") return null;
    const binding = module.imports.get(object.name as string);
    const origin = binding ? originOf(graph, binding) : { file: module.file, name: object.name as string };
    const init = origin && unwrapExpression(graph.modules.get(origin.file)?.decls.get(origin.name)?.init);
    const isContext = init?.type === "CallExpression" && unwrapExpression(init.callee)?.name === "createContext" && scope.bindings.get(object.name as string) === 1;
    return isContext ? { kind: "provider", name: object.name as string, status: null } : null;
  }
  if (tag.type !== "JSXIdentifier") return null;
  const name = tag.name as string;
  if (/^[a-z]/.test(name)) return TAGS.has(name) || name === "input" ? { kind: "layout", name, status: null } : null;
  if (scope.bindings.get(name) !== 1) return null;
  const binding = module.imports.get(name);
  const origin = binding ? originOf(graph, binding) : { file: module.file, name };
  if (!origin) return null;
  if (origin.external) return origin.file === "react" && /^(?:Fragment|Suspense)$/.test(origin.name) ? { kind: "provider", name: origin.name, status: null } : null;
  if (isPartFile(origin.file)) {
    const status = partStatus(graph, origin);
    return status === "target" || status === "shared" ? { kind: "part", name: origin.name, status, part: partKeyOf(origin.file) } : null;
  }
  if (isRegistered(view, origin)) return { kind: "view", name: origin.name, status: null };
  if (area === null && origin.file.startsWith(NEXT_DIR) && areaOf(origin.file) === null) {
    const decl = graph.modules.get(origin.file)?.decls.get(origin.name);
    return decl && (decl.type === "ClassDeclaration" || functionOf(decl) || isLazyArea(origin.file, decl)) ? { kind: "view", name, status: null } : null;
  }
  return isComponent(graph, origin) && drawnBy(graph, origin) === null ? { kind: "provider", name, status: null } : null;
}

const isAreaIndex = (from: string): boolean => (Object.keys(UI_AREAS) as Area[]).some((area) => from === `${UI_AREAS[area].dir}/index.tsx`);

function isLazyArea(file: string, decl: AstNode): boolean {
  const init = unwrapExpression(decl.init);
  if (init?.type !== "CallExpression" || unwrapExpression(init.callee)?.name !== "lazy") return false;
  return contains(init, (node) => node.type === "ImportExpression" && isAreaIndex(resolveFrom(file, staticStringValue(node.source) ?? "")));
}

function checkClass(view: View, at: AstNode, value: unknown): void {
  const texts = stringsOf(view.scope, value);
  if (!texts) return view.report(at, "class", "className must be readable from the source: write each class in full");
  const { area } = view;
  for (const token of new Set(texts.flatMap((text) => text.split(/\s+/)).filter(Boolean))) {
    if (LAYOUT_CLASS.test(token)) continue;
    if (area && token.startsWith(UI_AREAS[area].prefix)) {
      if (!view.screens.get(area)!.classes.has(token)) view.report(at, "class", `${token} is not in layout.css of this area`);
    } else view.report(at, "class", `${token} is not a layout class; the look comes from UI_PARTS`);
  }
}

function checkLayoutProp(view: View, tag: Tag, at: AstNode, name: string, value: unknown): void {
  const { report, scope, area } = view;
  if (tag.name === "input" && /^(?:type|onChange|multiple|accept)$/.test(name)) return;
  if (RAW_EVENT.test(name) || /^on[A-Z]/.test(name)) report(at, "event", `${name} on <${tag.name}>: give the action to a registered part`);
  else if (area === null && (name === "data-look" || name === "data-area")) {
    const text = stringsOf(scope, value);
    if (!text?.every((item) => (name === "data-look" ? item === "new" : item in UI_AREAS))) report(at, "attribute", `${name} takes a fixed value from UI_AREAS`);
  } else if (!ATTRIBUTES.test(name)) report(at, "attribute", `${name} on <${tag.name}>`);
  else if (name === "className") checkClass(view, at, value);
  else if (name === "role") {
    if (!stringsOf(scope, value)?.every((role) => role === "" || ROLES.has(role))) report(at, "attribute", "role takes only log or group; other roles come with a part");
  }
}

function checkProp(view: View, tag: Tag, at: AstNode, name: string, value: unknown): void {
  if (tag.kind === "layout") return checkLayoutProp(view, tag, at, name, value);
  if (/^(?:style|dangerouslySetInnerHTML|role|as|component|slot|classNames)$|className$|^data-/i.test(name)) {
    view.report(at, "attribute", `${name} on ${tag.name}: a view passes meaning, not looks`);
  } else if (tag.status === "shared" && RAW_EVENT.test(name)) view.report(at, "event", `${name} on ${tag.name}, which has no look of its own`);
}

/** A part's own helper whose result may be spread, such as commandListProps(), read where it is declared. Null for any other call, and when a result cannot be read. */
function partHelper(graph: UiGraph, module: UiModule, scope: StaticScope, call: AstNode): SpreadHelper | null {
  const callee = call.type === "CallExpression" ? unwrapExpression(call.callee) : undefined;
  const binding = callee?.type === "Identifier" && scope.bindings.get(callee.name as string) === 1 ? module.imports.get(callee.name as string) : undefined;
  const origin = binding && originOf(graph, binding);
  if (!origin || origin.external || !isPartFile(origin.file)) return null;
  if (partStatus(graph, origin) !== "target" || !/Props$/.test(origin.name) || drawnBy(graph, origin) !== null) return null;
  const home = graph.modules.get(origin.file)!;
  const fn = functionOf(home.decls.get(origin.name)!);
  if (!fn) return null;
  const helper = { scope: staticScope(home), results: resultsOf(fn) };
  return helper.results.every((result) => propsOf(helper.scope, result)) ? helper : null;
}

/** What one state of spread props writes, or null when it cannot be read. The part answers for what its helper writes, so there only the names count. */
function spreadProps(view: View, tag: Tag, node: AstNode | null): { readonly props: readonly StaticProp[]; readonly isOwn: boolean } | null {
  const helper = node && tag.kind === "part" ? view.scope.helperOf(node) : null;
  if (helper) return { props: helper.results.flatMap((result) => propsOf(helper.scope, result)!.map(([name]): StaticProp => [name, UNREAD])), isOwn: false };
  const props = node && propsOf(view.scope, node);
  return props && { props, isOwn: true };
}

function readProps(view: View, opening: AstNode, tag: Tag): StaticProp[] {
  const props: StaticProp[] = [];
  for (const attr of opening.attributes as AstNode[]) {
    if (attr.type === "JSXSpreadAttribute") {
      const branches = tag.name === "input" ? null : branchesOf(view.scope, attr.argument);
      const spreads = (branches ?? [null]).map((node) => spreadProps(view, tag, node));
      if (spreads.includes(null)) view.report(attr, "spread", `props spread into ${tag.name} cannot be read from the source`);
      for (const spread of spreads) {
        props.push(...(spread?.props ?? []));
        if (spread?.isOwn) for (const [name, value] of spread.props) checkProp(view, tag, attr, name, value);
      }
      continue;
    }
    const name = attr.name as AstNode;
    const key = name.type === "JSXNamespacedName" ? `${(name.namespace as AstNode).name as string}:${(name.name as AstNode).name as string}` : (name.name as string);
    const value = isAstNode(attr.value) && attr.value.type === "JSXExpressionContainer" ? attr.value.expression : (attr.value ?? true);
    props.push([key, value]);
    checkProp(view, tag, attr, key, value);
  }
  return props;
}

const isTrue = (value: unknown): boolean => value === true || unwrapExpression(value)?.value === true;

/** False for icons, marks, layout tags and nothing at all, which cannot open a menu or a popover. */
function takesPress(view: View, node: AstNode): boolean {
  const tag = node.type === "JSXElement" ? resolveTag(view, (node.openingElement as AstNode).name as AstNode) : null;
  return tag?.status === "target" && !PASSIVE_PARTS.has(tag.part);
}

function checkElement(view: View, element: AstNode): void {
  const { graph, report } = view;
  const opening = element.openingElement as AstNode;
  const tag = resolveTag(view, opening.name as AstNode);
  const written = view.module.source.slice((opening.name as AstNode).start, (opening.name as AstNode).end);
  if (!tag) {
    const fix = PART_FOR_TAG[written] ? takePart(graph, PART_FOR_TAG[written]) : /^[a-z]/.test(written) ? "use a layout tag or a part" : "import a registered part or register this view in screens.ts";
    return report(opening, "tag", `<${written}>: ${fix}`);
  }
  const props = readProps(view, opening, tag);
  if (tag.name === "input" && tag.kind === "layout") {
    const get = (name: string) => props.filter(([key]) => key === name).map(([, value]) => value);
    const [type, ...types] = get("type");
    const [hidden, ...others] = get("hidden");
    const isFile = staticStringValue(type) === "file" && isTrue(hidden) && types.length + others.length === 0;
    if (!isFile) report(opening, "tag", `<input>: ${takePart(graph, "TargetInput")}; only a hidden file picker is allowed`);
  }
  if (tag.status === "shared" && /Trigger$/.test(tag.name)) {
    const children = shown(element.children);
    const states = children.length === 1 ? branchesOf(view.scope, contentOf(children[0])) : null;
    if (!states?.every((node) => takesPress(view, node)) || !finalValues(view.scope, opening, "asChild")?.every(isTrue)) {
      report(opening, "trigger", `${tag.name} has no look of its own: add asChild and put one target part that takes a press in it`);
    }
  }
  for (const [name, value] of tag.kind === "part" ? props : []) {
    // An unknown tag has its own report.
    const states = (name === "trigger" && branchesOf(view.scope, value)) || [];
    if (states.some((node) => !takesPress(view, node) && !(node.type === "JSXElement" && !resolveTag(view, (node.openingElement as AstNode).name as AstNode)))) report(opening, "trigger", `${tag.name} opens from a target part that takes a press, in every state`);
  }
  if (tag.name === "TargetSettingsRow" && tag.kind === "part") {
    const partOf = (name: AstNode) => {
      const part = resolveTag(view, name);
      return part?.kind === "part" ? { name: part.name, status: part.status! } : null;
    };
    const isPassive = (name: AstNode): boolean => {
      const shown = resolveTag(view, name);
      return shown?.kind === "layout" || shown?.kind === "provider" || (shown?.kind === "part" && PASSIVE_PARTS.has(shown.part!));
    };
    const issue = settingsRowIssue({ graph, scope: view.scope, module: view.module, hiddenClasses: (view.area && view.screens.get(view.area)?.hidden) ?? new Set(), partOf, isPassive, isTitle: (name) => partOf(name)?.name === "GroupTitle" }, element, props);
    if (issue) report(opening, "settings-row", issue);
  }
}

function checkCode(view: View): void {
  const { module, area, report } = view;
  walkRuntime(module.program, (node) => {
    if (node.type === "JSXElement") checkElement(view, node);
    else if (node.type === "ImportExpression") {
      const from = resolveFrom(module.file, staticStringValue(node.source) ?? "");
      if (area !== null || !isAreaIndex(from)) report(node, "loader", "only the desktop entry loads code on demand, and only the index.tsx of an area");
    } else if (node.type === "MetaProperty" || (node.type === "CallExpression" && /^(?:require|eval|Function)$/.test(String(unwrapExpression(node.callee)?.name)))) {
      report(node, "loader", "views do not load or build code");
    } else if (node.type === "NewExpression" && unwrapExpression(node.callee)?.name === "Function") report(node, "loader", "views do not load or build code");
    const names =
      node.type === "MemberExpression" ? [memberPropertyName(node)]
      : node.type === "ObjectPattern" ? (node.properties as AstNode[]).map(objectPropertyKeyName)
      : node.type === "ObjectExpression" ? (node.properties as AstNode[]).map(objectPropertyKeyName).filter((name) => name === "$$typeof")
      : [];
    for (const name of names) if (name !== null && DOM_WRITES.has(name) && !(name === "className" && node.type === "ObjectPattern")) report(node, "dom", `${name}: a view never draws through the DOM`);
  });
}

/** A view that only hands its own props to one part adds nothing but a second name for it. */
function isPartAlias(view: View, decl: AstNode): boolean {
  const fn = functionOf(decl)!;
  const params = new Set((fn.params as unknown[]).flatMap(patternNames));
  const parts: AstNode[] = [];
  let layouts = 0;
  let ownContent = false;
  walkRuntime(fn.body, (node) => {
    if (node.type === "JSXText") ownContent ||= (node.value as string).trim() !== "";
    if (node.type !== "JSXElement") return;
    const tag = resolveTag(view, (node.openingElement as AstNode).name as AstNode);
    if (tag?.kind === "layout") layouts++;
    else if (tag?.kind !== "provider") parts.push(node);
    if (tag?.kind === "view") ownContent = true;
  });
  if (parts.length !== 1 || ownContent) return false;
  let forwards = 0;
  const attributes = ((parts[0]!.openingElement as AstNode).attributes as AstNode[]).map((attr) => attr.value ?? attr.argument);
  for (const item of [...attributes, ...(parts[0]!.children as unknown[])]) {
    const value = unwrapExpression(isAstNode(item) && item.type === "JSXExpressionContainer" ? item.expression : item);
    let root = value;
    while (root?.type === "MemberExpression") root = unwrapExpression(root.object);
    if (root?.type === "Identifier" && params.has(root.name as string)) forwards++;
    else if (value && value.type !== "JSXText" && !(value.type === "Literal" && !/^[A-Z]|\s/.test(String(value.value)))) return false;
  }
  return forwards > 0 || layouts === 0;
}

function checkViewFile(view: View): void {
  const { module, area, report } = view;
  if (area !== null) {
    for (const [name, decl] of module.decls) {
      if (!hasJsx(decl)) continue;
      if (!isRegistered(view, { file: module.file, name })) report(decl, "registry", `${name} draws a view: add it to screens.ts or write it inline`);
      else if (isPartAlias(view, decl)) report(decl, "alias", `${name} only renames a part`);
    }
  }
  checkImports(view);
  checkCode(view);
}

/** The target or pending export behind a declaration, whatever local name it has. */
function newPartOf(graph: UiGraph, { file, name, external }: Origin): string | null {
  if (external || !isPartFile(file)) return null;
  const exports = [...(graph.modules.get(file)?.exports ?? [])].filter(([, item]) => "local" in item && item.local === name).map(([exported]) => exported);
  return exports.find((exported) => /^(?:target|pending)$/.test(partStatus(graph, { file, name: exported }))) ?? null;
}

// Recovery must render before the desktop chunk loads. Every path to it must start in the desktop branch.
function desktopBootstrap(module: UiModule, at: AstNode): boolean {
  const { parents, references } = indexOf(module);
  const inside = (name: string, node: AstNode) => {
    const fn = module.decls.get(name);
    return fn && fn.start <= node.start && node.end <= fn.end;
  };
  const privateView = (name: string, allowed: (ref: AstNode) => boolean) => {
    const fn = module.decls.get(name);
    if (!fn || fn.type !== "FunctionDeclaration" || parents.get(fn)?.type !== "Program") return false;
    const uses = references.get(name)?.filter((ref) => ref !== fn.id) ?? [];
    return uses.length > 0 && uses.every((ref) => ref.type === "JSXIdentifier" && allowed(ref));
  };
  if (!inside("Desktop", at) && !["DesktopRecovery", "NextViews"].some((name) =>
    inside(name, at) && privateView(name, (ref) => !!inside("Desktop", ref)))) return false;
  return privateView("Desktop", (ref) => {
    const tag = parents.get(ref);
    const element = tag && parents.get(tag);
    const branch = element && parents.get(element);
    if (!branch || branch.type !== "ConditionalExpression" || branch.consequent !== element || !inside("App", branch)) return false;
    const test = branch.test as AstNode;
    return test.type === "UnaryExpression" && test.operator === "!" && (test.argument as AstNode).name === "mobile";
  });
}

/** Mobile and shared code may not depend on desktop-only parts, even within a mixed file. */
function checkOutgoing(graph: UiGraph, module: UiModule, report: Report): void {
  const { file, decls, exports } = module;
  const stop = (at: AstNode | number, origins: readonly Origin[]): void => {
    const name = origins.map((origin) => newPartOf(graph, origin)).find((found) => found !== null);
    if (file === APP && typeof at !== "number" && desktopBootstrap(module, at)) {
      if (origins.some((origin) => partStatus(graph, origin) === "legacy")) report(at, "entry", "mobile parts cannot render in the desktop shell");
      if (name && at.type === "JSXIdentifier" && /^(?:Loader|LoadFailed|Confirm)$/.test(name) && origins.length === 1 && partStatus(graph, origins[0]!) === "target") return;
    }
    if (name) report(at, "outgoing", `${name} is a desktop part and cannot be used by mobile or shared code`);
  };
  const check = (root: AstNode): void => namesTaken(graph, module, root).forEach((use) => stop(use.at, originsOf(graph, use)));
  if (!isPartFile(file)) return check(module.program);
  const old = [...exports].filter(([exported]) => !/^(?:target|pending)$/.test(partStatus(graph, { file, name: exported })));
  const queue = new Set<string>();
  for (const [, item] of old) {
    if ("local" in item) queue.add(item.local);
    else stop(0, originsOf(graph, item));
  }
  for (const name of queue) {
    const decl = decls.get(name);
    if (!decl) continue;
    check(decl);
    walkRuntime(decl, (node) => {
      if ((node.type !== "Identifier" && node.type !== "JSXIdentifier") || !decls.has(node.name as string) || node.name === name) return;
      if (newPartOf(graph, { file, name: node.name as string })) stop(node, [{ file, name: node.name as string }]);
      else queue.add(node.name as string);
    });
  }
}

function checkOutside(graph: UiGraph, module: UiModule, report: Report): void {
  const { file } = module;
  const isPart = isPartFile(file);
  const edge = (from: string, at: number, dynamic: boolean): void => {
    const isAllowed = dynamic && file === APP && from === DESKTOP_ENTRY;
    if (from.startsWith(NEXT_DIR) && !isAllowed) report(at, "entry", `only ${APP} loads the desktop, on demand and through ${DESKTOP_ENTRY}`);
    else if (file.startsWith("src/web/") && /\.tsx?$/.test(from) && !graph.modules.has(from)) report(at, "test-code", `${from} is not production code`);
  };
  checkOutgoing(graph, module, report);
  for (const { moduleRequest, start } of module.module.staticImports) {
    if (/^import\s+type\b/.test(module.source.slice(start))) continue;
    const from = resolveFrom(file, moduleRequest.value);
    if (moduleRequest.value.startsWith(".")) edge(from, start, false);
  }
  for (const { entries } of module.module.staticExports) {
    for (const { moduleRequest, isType, start } of entries) if (!isType && moduleRequest?.value.startsWith(".")) edge(resolveFrom(file, moduleRequest.value), start, false);
  }
  walkRuntime(module.program, (node) => {
    if (node.type === "ImportExpression") {
      const path = staticStringValue(node.source);
      if (path === null && file.startsWith("src/web/")) report(node, "entry", "use a static module path");
      else if (path?.startsWith(".")) edge(resolveFrom(file, path), node.start, true);
    } else if (node.type === "MemberExpression" && memberPropertyName(node) === "glob" && (node.object as AstNode).type === "MetaProperty") report(node, "entry", "import.meta.glob hides what it loads");
    const text = node.type === "Literal" && typeof node.value === "string" ? node.value : node.type === "TemplateElement" ? (node.value as { raw: string }).raw : "";
    if (!isPart && file.startsWith("src/web/") && /(?:^|\s)(?:t|n[spcw])-[a-z][\w-]*(?:\s|$)|--t-[a-z]|data-(?:look|area)\b/.test(text)) {
      report(node, "look", "the target look stays in UI_PARTS and src/web/next");
    }
  });
}

/** Target and shared exports may use each other, but never an old look. */
function checkParts(graph: UiGraph, report: (file: string) => Report): void {
  for (const file of new Set(Object.values({ ...UI_PARTS, ...UI_PARTS_TO_BUILD }))) {
    const module = graph.modules.get(file);
    for (const [exported, item] of module?.exports ?? []) {
      if (!("local" in item) || !/^(?:target|shared)$/.test(partStatus(graph, { file, name: exported }))) continue;
      const trusted = (origin: Origin) => isPartFile(origin.file) && !/^(?:legacy|pending)$/.test(partStatus(graph, origin));
      const drawing = drawnBy(graph, { file, name: item.local }, trusted);
      if (drawing) report(file)(module!.decls.get(item.local) ?? 0, "part", `${exported} brings in ${drawing.name} from ${drawing.file}, which is not a target part`);
    }
  }
}

/** Checks every web source against the target rules: desktop views, their layout and the boundary with mobile. */
export function checkUiViews(files: ReadonlyMap<string, string>, owners?: UiGraph["owners"]): ViewIssue[] {
  const graph = buildUiGraph(files, owners);
  const issues: ViewIssue[] = [];
  const reportIn = (file: string): Report => reporter(issues, file, files.get(file) ?? "");
  const screens = new Map<Area, Screens>();
  for (const area of Object.keys(UI_AREAS) as Area[]) {
    const { dir } = UI_AREAS[area];
    const css = `${dir}/layout.css`;
    const layout = areaCssIssues(area, files.get(css) ?? "");
    for (const { offset, rule, detail } of layout.issues) reportIn(css)(offset, rule, detail);
    screens.set(area, { list: readScreens(graph, area, reportIn(`${dir}/screens.ts`)), classes: layout.classes, hidden: layout.hidden });
    const index = graph.modules.get(`${dir}/index.tsx`);
    if (files.has(css) && !index?.module.staticImports.some((item) => resolveFrom(index.file, item.moduleRequest.value) === css)) reportIn(css)(0, "file", "index.tsx of this area must import it");
  }
  for (const [file, source] of files) {
    const report = reportIn(file);
    const retired = /desktop-progress|agent-hub\.desktopProgress|Back to current desktop|["']New desktop["']/.exec(source);
    if (retired) report(retired.index, "entry", "every build must open the same desktop");
    const module = graph.modules.get(file);
    const area = areaOf(file);
    if (!file.startsWith(NEXT_DIR)) {
      if (module) checkOutside(graph, module, report);
      else if (file !== "src/web/ui/target.css" && /data-look|data-area|--t-[a-z]|\.n[spcw]-|next\//.test(source)) report(0, "look", "the target look stays in UI_PARTS and src/web/next");
      continue;
    }
    if (!module) {
      if (!area || file !== `${UI_AREAS[area].dir}/layout.css`) report(0, "file", "an area holds views, logic and one layout.css");
      continue;
    }
    const isClassHelper = (callee: AstNode): boolean => {
      const binding = callee.type === "Identifier" ? module.imports.get(callee.name as string) : undefined;
      return binding?.from === CLASS_HELPER && binding.name === "cn";
    };
    if (area && file === `${UI_AREAS[area].dir}/screens.ts`) continue;
    const scope: StaticScope = staticScope(module, { isClassHelper, helperOf: (call) => partHelper(graph, module, scope, call) });
    checkViewFile({ graph, module, area, screens, scope, report });
  }
  checkParts(graph, reportIn);
  return issues;
}
