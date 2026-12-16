import { execFile } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { promisify } from "node:util";
import { parseSync } from "oxc-parser";
import { describe, expect, it } from "vitest";
import {
  AST_EXPRESSION_WRAPPERS as WRAPPERS,
  isAstNode,
  memberPropertyName,
  objectPropertyKeyName,
  staticStringValue,
  unwrapExpression as unwrap,
  type AstNode,
} from "../../../test/ast-guard.ts";
import * as limits from "../../shared/limits.ts";
import { resolveHubPaths } from "../../shared/paths.ts";
import {
  RESOURCE_REGISTRY,
  findResourceEntry,
  validateResourceRegistry,
  type ResourceRegistryEntry,
} from "../../shared/resource-registry.ts";
import { PARENT_SESSION_ENV } from "../driver/protocol.ts";
import { openTestDb } from "../store/test-helpers.ts";

const execFileAsync = promisify(execFile);

function migratedTableNames(): string[] {
  const db = openTestDb();
  try {
    return db
      .all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .map((row) => row.name);
  } finally {
    db.close();
  }
}

function hubPathStringKeys(): string[] {
  const resolved = resolveHubPaths({}, "/tmp/test-home");
  return Object.entries(resolved)
    .filter(([, value]) => typeof value === "string")
    .map(([key]) => key)
    .sort();
}

function exportedNumericLimitNames(): Set<string> {
  return new Set(
    Object.entries(limits)
      .filter(([, value]) => typeof value === "number")
      .map(([name]) => name),
  );
}

const REPO_ROOT = join(import.meta.dirname, "..", "..", "..");

function productionSourceFiles(): string[] {
  const srcRoot = join(REPO_ROOT, "src");
  return (readdirSync(srcRoot, { recursive: true }) as string[])
    .filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file) && !/(^|[\\/])(test-helpers|test-utils)\.tsx?$/.test(file) && !file.includes("fixture"))
    .map((file) => relative(REPO_ROOT, join(srcRoot, file)).split(sep).join("/"));
}

const OWNER_TAG_MODULES = new Set(["src/daemon/platform/process-tag.ts", "src/daemon/platform/index.ts"]);
const OWNER_TAG_BUILDER_EXPORT = /^make[A-Z]\w*OwnerTag$/u;
const FORBIDDEN_BUILDER_DECL = /^(?:make[A-Z]\w*OwnerTag|\w*OwnerToken)$/u;
const OWNER_TAG_PREFILTER = /ENV_SESSION_OWNER_TAG|OwnerTag|OwnerToken|:\$\{[^}]*nonce/iu;
const FUNC_TYPES = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"]);

function isIdent(node: unknown, name: string): boolean {
  const expr = unwrap(node);
  return expr?.type === "Identifier" && expr.name === name;
}

function collectPatternNames(pattern: unknown, out: Set<string>): void {
  const node = isAstNode(pattern) ? pattern : undefined;
  if (!node) return;
  if (node.type === "Identifier") out.add(node.name as string);
  else if (node.type === "AssignmentPattern") collectPatternNames(node.left, out);
  else if (node.type === "RestElement") collectPatternNames(node.argument, out);
  else if (node.type === "ObjectPattern") {
    for (const prop of (node.properties as unknown[] | undefined) ?? []) {
      if (isAstNode(prop)) collectPatternNames(prop.type === "RestElement" ? prop.argument : prop.value, out);
    }
  } else if (node.type === "ArrayPattern") {
    for (const elem of (node.elements as unknown[] | undefined) ?? []) collectPatternNames(elem, out);
  }
}

function exprContainsNonce(node: unknown): boolean {
  if (Array.isArray(node)) return node.some(exprContainsNonce);
  if (!isAstNode(node)) return false;
  if (node.type === "Identifier" && /nonce/iu.test(node.name as string)) return true;
  for (const [key, value] of Object.entries(node)) {
    if (key === "type" || key === "start" || key === "end") continue;
    if (exprContainsNonce(value)) return true;
  }
  return false;
}

function isRawNonSessionNonceTemplate(node: AstNode): boolean {
  if (node.type !== "TemplateLiteral") return false;
  const quasis = (node.quasis as AstNode[] | undefined) ?? [];
  const expressions = (node.expressions as AstNode[] | undefined) ?? [];
  for (let i = 0; i < expressions.length; i++) {
    const rawBefore = ((quasis[i]?.value as { raw?: string } | undefined)?.raw ?? "");
    if (!rawBefore.endsWith(":")) continue;
    // Allow daemon-wide suffix scan `:${tagNonce}` and single-session lookup `s${id}:${nonce}` outside ENV_SESSION_OWNER_TAG writes.
    if (i === 0 && rawBefore === ":") continue;
    if (i === 1 && rawBefore === ":" && ((quasis[0]?.value as { raw?: string } | undefined)?.raw ?? "") === "s") continue;
    if (exprContainsNonce(expressions[i])) return true;
  }
  return false;
}

interface OwnerTagScope {
  params: Set<string>;
  locals: Map<string, AstNode[]>;
}

function collectScopeLocals(root: unknown): Map<string, AstNode[]> {
  const locals = new Map<string, AstNode[]>();
  const add = (name: string, expr: AstNode) => {
    const list = locals.get(name) ?? [];
    list.push(expr);
    locals.set(name, list);
  };
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(visit);
    if (!isAstNode(node) || (node !== root && FUNC_TYPES.has(node.type))) return;
    if (node.type === "VariableDeclarator" && isAstNode(node.id) && node.id.type === "Identifier" && isAstNode(node.init)) {
      add(node.id.name as string, node.init);
    } else if (node.type === "AssignmentExpression" && isAstNode(node.left) && node.left.type === "Identifier" && isAstNode(node.right)) {
      add(node.left.name as string, node.right);
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === "type" || key === "start" || key === "end") continue;
      visit(value);
    }
  };
  visit(root);
  return locals;
}

function isParamPassthrough(expr: AstNode, scopes: readonly OwnerTagScope[]): boolean {
  let current: AstNode | undefined = expr;
  while (current?.type === "MemberExpression" && !current.computed) {
    const prop = current.property as AstNode | undefined;
    if (prop?.type !== "Identifier" || /nonce/iu.test(prop.name as string)) return false;
    current = unwrap(current.object);
  }
  if (current?.type !== "Identifier") return false;
  const name = current.name as string;
  if (/nonce/iu.test(name)) return false;
  for (let i = scopes.length - 1; i >= 0; i--) {
    const scope = scopes[i]!;
    if (scope.locals.has(name)) return false;
    if (scope.params.has(name)) return true;
  }
  return false;
}

function isTrustedOwnerTagExpr(
  node: unknown,
  scopes: readonly OwnerTagScope[],
  builders: ReadonlySet<string>,
  namespaces: ReadonlySet<string>,
  visiting: Set<string>,
): boolean {
  const expr = unwrap(node);
  if (!expr) return false;
  if (expr.type === "CallExpression") {
    const callee = unwrap(expr.callee);
    if (callee?.type === "Identifier") return builders.has(callee.name as string);
    if (callee?.type === "MemberExpression" && !callee.computed) {
      const obj = unwrap(callee.object);
      const prop = callee.property as AstNode | undefined;
      return obj?.type === "Identifier" && namespaces.has(obj.name as string) && prop?.type === "Identifier" && OWNER_TAG_BUILDER_EXPORT.test(prop.name as string);
    }
    return false;
  }
  if (expr.type === "Identifier") {
    const name = expr.name as string;
    for (let i = scopes.length - 1; i >= 0; i--) {
      const scope = scopes[i]!;
      const inits = scope.locals.get(name);
      if (inits !== undefined) {
        if (visiting.has(name)) return false;
        visiting.add(name);
        const ok = inits.length > 0 && inits.every((init) => isTrustedOwnerTagExpr(init, scopes, builders, namespaces, visiting));
        visiting.delete(name);
        return ok;
      }
      if (scope.params.has(name)) return !/nonce/iu.test(name);
    }
    return false;
  }
  if (expr.type === "MemberExpression") return isParamPassthrough(expr, scopes);
  if (expr.type === "ConditionalExpression") {
    return isTrustedOwnerTagExpr(expr.consequent, scopes, builders, namespaces, visiting)
      && isTrustedOwnerTagExpr(expr.alternate, scopes, builders, namespaces, visiting);
  }
  if (expr.type === "LogicalExpression" && (expr.operator === "??" || expr.operator === "||")) {
    return isTrustedOwnerTagExpr(expr.left, scopes, builders, namespaces, visiting)
      && isTrustedOwnerTagExpr(expr.right, scopes, builders, namespaces, visiting);
  }
  return false;
}

function collectVerifiedBuilderImports(file: string, body: readonly AstNode[]): { builders: Set<string>; namespaces: Set<string> } {
  const builders = new Set<string>();
  const namespaces = new Set<string>();
  for (const stmt of body) {
    if (stmt.type !== "ImportDeclaration" || stmt.importKind === "type") continue;
    const spec = (stmt.source as { value?: string } | undefined)?.value;
    if (!spec || (!spec.startsWith("./") && !spec.startsWith("../"))) continue;
    const target = relative(REPO_ROOT, join(REPO_ROOT, dirname(file), spec)).split(sep).join("/");
    if (!OWNER_TAG_MODULES.has(target)) continue;
    for (const item of (stmt.specifiers as AstNode[] | undefined) ?? []) {
      if (item.type === "ImportNamespaceSpecifier" && isAstNode(item.local)) {
        namespaces.add(item.local.name as string);
      } else if (item.type === "ImportSpecifier" && item.importKind !== "type" && isAstNode(item.imported) && isAstNode(item.local)) {
        const importedName = (item.imported.name ?? item.imported.value) as string | undefined;
        if (importedName && OWNER_TAG_BUILDER_EXPORT.test(importedName)) builders.add(item.local.name as string);
      }
    }
  }
  return { builders, namespaces };
}

function hasRawOwnerTagBuilder(file: string, source: string): boolean {
  const { program, errors } = parseSync(file, source);
  if (errors.length > 0) throw new Error(`${file} does not parse: ${errors[0]!.message}`);
  const body = (program.body as unknown as AstNode[]) ?? [];
  const { builders, namespaces } = collectVerifiedBuilderImports(file, body);
  let violated = false;

  const walk = (node: unknown, scopes: readonly OwnerTagScope[]): void => {
    if (violated) return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item, scopes);
      return;
    }
    if (!isAstNode(node)) return;
    if (node.type === "ImportDeclaration") return;
    if (node.type === "FunctionDeclaration" && isAstNode(node.id) && FORBIDDEN_BUILDER_DECL.test(node.id.name as string)) {
      violated = true;
      return;
    }
    if (node.type === "VariableDeclarator" && isAstNode(node.id) && node.id.type === "Identifier" && FORBIDDEN_BUILDER_DECL.test(node.id.name as string)) {
      violated = true;
      return;
    }
    if (isRawNonSessionNonceTemplate(node)) {
      violated = true;
      return;
    }
    if (node.type === "Property" && node.computed === true && isIdent(node.key, "ENV_SESSION_OWNER_TAG")) {
      if (!isTrustedOwnerTagExpr(node.value, scopes, builders, namespaces, new Set())) {
        violated = true;
        return;
      }
    }
    if (
      node.type === "AssignmentExpression"
      && isAstNode(node.left)
      && node.left.type === "MemberExpression"
      && node.left.computed === true
      && isIdent(node.left.property, "ENV_SESSION_OWNER_TAG")
    ) {
      if (!isTrustedOwnerTagExpr(node.right, scopes, builders, namespaces, new Set())) {
        violated = true;
        return;
      }
    }
    if (FUNC_TYPES.has(node.type)) {
      const params = new Set<string>();
      for (const p of (node.params as unknown[] | undefined) ?? []) collectPatternNames(p, params);
      const nextScopes = [...scopes, { params, locals: collectScopeLocals(node.body) }];
      walk(node.body, nextScopes);
      return;
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === "type" || key === "start" || key === "end") continue;
      walk(value, scopes);
    }
  };

  walk(program, [{ params: new Set(), locals: collectScopeLocals(program) }]);
  return violated;
}

function findRawOwnerTagBuilders(sources: ReadonlyMap<string, string>): string[] {
  const offenders: string[] = [];
  for (const [file, source] of sources) {
    if (file === "src/daemon/platform/process-tag.ts") continue;
    if (!OWNER_TAG_PREFILTER.test(source)) continue;
    if (hasRawOwnerTagBuilder(file, source)) offenders.push(file);
  }
  return offenders.sort();
}

const RAW_CHILD_PROCESS_ALLOWLIST = new Set([
  "src/daemon/driver/process.ts",
  "src/daemon/git/gh.ts",
  "src/daemon/git/git.ts",
  "src/daemon/open-file.ts",
  "src/daemon/pick-folder.ts",
  "src/daemon/platform/process-tag.ts",
  "src/daemon/platform/sleep.ts",
  "src/daemon/platform/win32/acl.ts",
  "src/daemon/platform/win32/process-tree.ts",
]);
const DYNAMIC_MODULE_LOADER_ALLOWLIST: Readonly<Record<string, ReadonlySet<string>>> = {
  "src/daemon/platform/pty.ts": new Set(["@lydell/node-pty"]),
  "src/daemon/platform/win32/mxc-readonly.ts": new Set(["@microsoft/mxc-sdk/v1"]),
};
const DYNAMIC_IMPORT_EXPRESSION_ALLOWLIST = new Set(["src/vendors/load.ts"]);
const ASYNC_CHILD_PROCESS_EXPORTS = new Set(["spawn", "execFile", "exec", "fork"]);
const CHILD_PROCESS_SPECIFIERS = new Set(["node:child_process", "child_process"]);
const NODE_MODULE_SPECIFIERS = new Set(["node:module", "module"]);
const SPAWN_OWNED_MODULES = new Set(["src/daemon/platform/index.ts", "src/daemon/platform/win32/process-tree.ts"]);
const PROCESS_LEDGER_MODULE = "src/daemon/process-ledger.ts";
const FEISHU_SDK_FILE = "src/daemon/feishu/sdk.ts";
const FEISHU_SDK_IMPORTER = "src/daemon/feishu/context.ts";
const FEISHU_SDK_PKG = "@larksuiteoapi/node-sdk";

function isSpawnOwnedModule(target: string | null): target is string {
  return target !== null && (
    SPAWN_OWNED_MODULES.has(target)
    || target === "src/daemon/platform"
    || /^src\/daemon\/platform\/(?:index|win32\/process-tree)(?:\.[cm]?[jt]s)?$/u.test(target)
  );
}

function resolveRelativeModule(file: string, spec: string | null | undefined): string | null {
  if (!spec || (!spec.startsWith("./") && !spec.startsWith("../"))) return null;
  const clean = spec.split(/[?#]/, 1)[0]!;
  return relative(REPO_ROOT, join(REPO_ROOT, dirname(file), clean)).split(sep).join("/");
}

interface ParsedModule {
  program: AstNode;
  imports: { spec: string | null; topLevel: boolean }[];
  requires: (string | null)[];
  hasGetBuiltinModule: boolean;
}

const parsedModuleCache = new WeakMap<ReadonlyMap<string, string>, Map<string, ParsedModule>>();

function runtimeReexportSpecifiers(stmt: AstNode): { spec: string; names: string[] | "*" } | null {
  if (stmt.exportKind === "type" || !stmt.source) return null;
  const spec = (stmt.source as { value?: string }).value;
  if (!spec) return null;
  if (stmt.type === "ExportAllDeclaration") return { spec, names: "*" };
  if (stmt.type !== "ExportNamedDeclaration") return null;
  const names = ((stmt.specifiers as AstNode[] | undefined) ?? []).flatMap((item) => {
    if (item.exportKind === "type" || !isAstNode(item.local)) return [];
    const local = (item.local.name ?? item.local.value) as string | undefined;
    return local ? [local] : [];
  });
  return names.length > 0 ? { spec, names } : null;
}

function scanModuleRuntime(program: AstNode): Omit<ParsedModule, "program"> {
  const imports: { spec: string | null; topLevel: boolean }[] = [];
  const requires: (string | null)[] = [];
  let hasGetBuiltinModule = false;
  const visit = (node: unknown, inLazyFunction: boolean, isCallee: boolean): void => {
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) visit(node[i], inLazyFunction, false);
      return;
    }
    if (!isAstNode(node)) return;
    if (node.type.startsWith("TS") && !WRAPPERS.has(node.type)) return;
    if ((node.type === "ImportDeclaration" || node.type === "ImportSpecifier") && node.importKind === "type") return;
    if ((node.type === "ExportNamedDeclaration" || node.type === "ExportAllDeclaration" || node.type === "ExportSpecifier") && node.exportKind === "type") return;
    if (WRAPPERS.has(node.type)) return visit(node.expression, inLazyFunction, isCallee);
    if (!hasGetBuiltinModule) {
      if (node.type === "Identifier" && node.name === "getBuiltinModule") {
        hasGetBuiltinModule = true;
      } else if (
        (node.type === "Literal" || node.type === "TemplateLiteral" || (node.type === "BinaryExpression" && node.operator === "+"))
        && staticStringValue(node) === "getBuiltinModule"
      ) {
        hasGetBuiltinModule = true;
      } else if (node.type === "MemberExpression" && node.computed && staticStringValue(node.property) === null) {
        const obj = unwrap(node.object);
        if (isIdent(obj, "process") || (obj?.type === "MemberExpression" && memberPropertyName(obj) === "process")) {
          hasGetBuiltinModule = true;
        }
      }
    }
    if (FUNC_TYPES.has(node.type)) {
      const nextLazy = isCallee ? inLazyFunction : true;
      visit(node.params, nextLazy, false);
      visit(node.body, nextLazy, false);
      return;
    }
    if (node.type === "ImportExpression") {
      imports.push({ spec: staticStringValue(node.source), topLevel: !inLazyFunction });
    } else if (node.type === "CallExpression") {
      const callee = unwrap(node.callee);
      const isBareRequire =
        (callee?.type === "Identifier" && callee.name === "require")
        || (callee?.type === "MemberExpression" && memberPropertyName(callee) === "require" && (isIdent(callee.object, "globalThis") || isIdent(callee.object, "global")));
      if (isBareRequire) requires.push(staticStringValue((node.arguments as unknown[] | undefined)?.[0]));
      visit(node.callee, inLazyFunction, true);
      visit(node.arguments, inLazyFunction, false);
      return;
    }
    for (const key in node) {
      if (key !== "type" && key !== "start" && key !== "end") visit(node[key], inLazyFunction, false);
    }
  };
  visit(program, false, false);
  return { imports, requires, hasGetBuiltinModule };
}

function getParsedModule(sources: ReadonlyMap<string, string>, file: string, source: string): ParsedModule {
  let cache = parsedModuleCache.get(sources);
  if (!cache) {
    cache = new Map();
    parsedModuleCache.set(sources, cache);
  }
  let parsed = cache.get(file);
  if (!parsed) {
    const { program, errors } = parseSync(file, source);
    if (errors.length > 0) throw new Error(`${file} does not parse: ${errors[0]!.message}`);
    const astProgram = program as unknown as AstNode;
    parsed = { program: astProgram, ...scanModuleRuntime(astProgram) };
    cache.set(file, parsed);
  }
  return parsed;
}

function checkAllowlistedCreateRequire(
  file: string,
  program: AstNode,
  createRequireNames: ReadonlySet<string>,
  allowedSpecifiers: ReadonlySet<string>,
  violations: string[],
): void {
  const isCrCall = (node: unknown): node is AstNode => {
    const expr = unwrap(node);
    const callee = expr?.type === "CallExpression" ? unwrap(expr.callee) : undefined;
    return callee?.type === "Identifier" && createRequireNames.has(callee.name as string);
  };
  const boundRequireFns = new Set<string>();
  const boundInitCalls = new Set<AstNode>();
  for (const stmt of (program.body as AstNode[] | undefined) ?? []) {
    if (stmt.type !== "VariableDeclaration" || stmt.kind !== "const") continue;
    for (const decl of (stmt.declarations as AstNode[] | undefined) ?? []) {
      const init = unwrap(decl.init);
      if (isAstNode(decl.id) && decl.id.type === "Identifier" && init && isCrCall(init)) {
        boundRequireFns.add(decl.id.name as string);
        boundInitCalls.add(init);
      }
    }
  }
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) visit(node[i]);
      return;
    }
    if (!isAstNode(node) || node.type === "ImportDeclaration" || (node.type.startsWith("TS") && !WRAPPERS.has(node.type))) return;
    if (WRAPPERS.has(node.type)) return visit(node.expression);
    if (node.type === "VariableDeclarator") {
      const init = unwrap(node.init);
      if (init && boundInitCalls.has(init)) return visit(init.arguments);
    }
    if (node.type === "CallExpression") {
      const callee = unwrap(node.callee);
      const isDirect = isCrCall(callee);
      const isBound = callee?.type === "Identifier" && boundRequireFns.has(callee.name as string);
      if (isDirect || isBound) {
        const spec = staticStringValue((node.arguments as unknown[] | undefined)?.[0]);
        if (!spec || !allowedSpecifiers.has(spec)) violations.push(`${file} loads disallowed module ${spec ?? "<dynamic>"} via createRequire`);
        if (isDirect) visit(callee.arguments);
        return visit(node.arguments);
      }
      if (isCrCall(node)) {
        violations.push(`${file} lets createRequire(...) escape instead of calling it only for allowed specifiers`);
        return visit(node.arguments);
      }
    }
    if (node.type === "Identifier" && (createRequireNames.has(node.name as string) || boundRequireFns.has(node.name as string))) {
      violations.push(`${file} aliases or escapes ${node.name as string}`);
      return;
    }
    if (node.type === "MemberExpression") {
      visit(node.object);
      if (node.computed) visit(node.property);
      return;
    }
    if (node.type === "Property" || node.type === "MethodDefinition" || node.type === "PropertyDefinition") {
      if (node.computed) visit(node.key);
      return visit(node.value);
    }
    if (node.type === "ExportSpecifier") return visit(node.local);
    for (const key in node) if (key !== "type" && key !== "start" && key !== "end") visit(node[key]);
  };
  visit(program.body);
}

function findDynamicModuleLoaderViolations(
  sources: ReadonlyMap<string, string>,
  allowlist: Readonly<Record<string, ReadonlySet<string>>> = DYNAMIC_MODULE_LOADER_ALLOWLIST,
  dynamicImportAllowlist: ReadonlySet<string> = DYNAMIC_IMPORT_EXPRESSION_ALLOWLIST,
): string[] {
  const violations: string[] = [];
  for (const [file, source] of sources) {
    const { program, imports, requires, hasGetBuiltinModule } = getParsedModule(sources, file, source);
    if (hasGetBuiltinModule) violations.push(`${file} references getBuiltinModule`);
    const allowedSpecifiers = allowlist[file];
    const createRequireNames = new Set<string>();
    for (const stmt of (program.body as AstNode[] | undefined) ?? []) {
      const reexport = runtimeReexportSpecifiers(stmt);
      if (reexport && NODE_MODULE_SPECIFIERS.has(reexport.spec)) {
        violations.push(`${file} re-exports ${reexport.spec}`);
        continue;
      }
      if (stmt.type !== "ImportDeclaration" || stmt.importKind === "type" || !hasRuntimeImportSpecifiers(stmt)) continue;
      const spec = (stmt.source as { value?: string } | undefined)?.value;
      if (!spec || !NODE_MODULE_SPECIFIERS.has(spec)) continue;
      if (!allowedSpecifiers) {
        violations.push(`${file} imports ${spec} outside DYNAMIC_MODULE_LOADER_ALLOWLIST`);
        continue;
      }
      const specifiers = (stmt.specifiers as AstNode[] | undefined) ?? [];
      if (specifiers.length === 0) violations.push(`${file} side-effect imports ${spec}; allowlisted loaders may only import createRequire`);
      for (const item of specifiers) {
        if (item.type === "ImportSpecifier" && item.importKind === "type") continue;
        const imported = item.type === "ImportSpecifier" && isAstNode(item.imported) ? ((item.imported.name ?? item.imported.value) as string | undefined) : undefined;
        if (imported === "createRequire" && isAstNode(item.local)) createRequireNames.add(item.local.name as string);
        else violations.push(`${file} imports disallowed binding from ${spec}; allowlisted loaders may only import createRequire`);
      }
    }
    for (const { spec } of imports) {
      if (spec === null && !dynamicImportAllowlist.has(file)) {
        violations.push(`${file} uses a non-static dynamic import() outside DYNAMIC_IMPORT_EXPRESSION_ALLOWLIST`);
      } else if (spec !== null && NODE_MODULE_SPECIFIERS.has(spec)) {
        violations.push(`${file} dynamically imports ${spec}`);
      }
    }
    for (const spec of requires) violations.push(`${file} calls bare require(${spec ?? "<dynamic>"})`);
    if (allowedSpecifiers && createRequireNames.size > 0) {
      checkAllowlistedCreateRequire(file, program, createRequireNames, allowedSpecifiers, violations);
    }
  }
  return violations.sort();
}

function isChildProcessRuntimeImportOrReexport(stmt: AstNode): boolean {
  const reexport = runtimeReexportSpecifiers(stmt);
  if (reexport) {
    return CHILD_PROCESS_SPECIFIERS.has(reexport.spec)
      && (reexport.names === "*" || reexport.names.some((name) => name === "default" || ASYNC_CHILD_PROCESS_EXPORTS.has(name)));
  }
  if (stmt.type !== "ImportDeclaration" || stmt.importKind === "type") return false;
  const spec = (stmt.source as { value?: string } | undefined)?.value;
  if (!spec || !CHILD_PROCESS_SPECIFIERS.has(spec)) return false;
  return ((stmt.specifiers as AstNode[] | undefined) ?? []).some((item) => {
    if (item.type === "ImportNamespaceSpecifier" || item.type === "ImportDefaultSpecifier") return true;
    if (item.type !== "ImportSpecifier" || item.importKind === "type" || !isAstNode(item.imported)) return false;
    const imported = (item.imported.name ?? item.imported.value) as string | undefined;
    return imported === "default" || (imported !== undefined && ASYNC_CHILD_PROCESS_EXPORTS.has(imported));
  });
}

function findRawAsyncChildProcessModules(sources: ReadonlyMap<string, string>): string[] {
  const hits: string[] = [];
  for (const [file, source] of sources) {
    if ((!file.startsWith("src/daemon/") && !file.startsWith("src/vendors/")) || file.includes("/fixtures/")) continue;
    const { program, imports, requires } = getParsedModule(sources, file, source);
    const body = (program.body as AstNode[] | undefined) ?? [];
    const hasDynamic =
      imports.some((entry) => entry.spec !== null && CHILD_PROCESS_SPECIFIERS.has(entry.spec))
      || requires.some((spec) => spec !== null && CHILD_PROCESS_SPECIFIERS.has(spec));
    if (body.some(isChildProcessRuntimeImportOrReexport) || hasDynamic) hits.push(file);
  }
  return hits.sort();
}

interface SpawnObligation {
  call: AstNode;
  resultVars: Set<string>;
  childVars: Set<string>;
  detachedVars: Set<string>;
  tracked: boolean;
}

function statementContainsAwait(node: unknown): boolean {
  if (Array.isArray(node)) return node.some(statementContainsAwait);
  if (!isAstNode(node) || FUNC_TYPES.has(node.type)) return false;
  if (node.type === "AwaitExpression") return true;
  if (node.type === "ForOfStatement" && node.await === true) return true;
  for (const [key, value] of Object.entries(node)) {
    if (key === "type" || key === "start" || key === "end") continue;
    if (statementContainsAwait(value)) return true;
  }
  return false;
}

function collectShadowedNamesInBlock(stmts: readonly AstNode[]): Set<string> {
  const names = new Set<string>();
  for (const stmt of stmts) {
    if ((stmt.type === "FunctionDeclaration" || stmt.type === "ClassDeclaration") && isAstNode(stmt.id)) names.add(stmt.id.name as string);
    else if (stmt.type === "VariableDeclaration") {
      for (const decl of (stmt.declarations as AstNode[] | undefined) ?? []) collectPatternNames(decl.id, names);
    }
  }
  return names;
}

interface SpawnTrackingImports {
  spawnOwnedFns: Set<string>;
  spawnOwnedNamespaces: Set<string>;
  trackChildFns: Set<string>;
  trackChildNamespaces: Set<string>;
}

function collectSpawnTrackingImports(file: string, body: readonly AstNode[], violations: string[]): SpawnTrackingImports {
  const result: SpawnTrackingImports = {
    spawnOwnedFns: new Set(),
    spawnOwnedNamespaces: new Set(),
    trackChildFns: new Set(),
    trackChildNamespaces: new Set(),
  };
  for (const stmt of body) {
    const reexport = runtimeReexportSpecifiers(stmt);
    if (reexport) {
      const target = resolveRelativeModule(file, reexport.spec);
      if (isSpawnOwnedModule(target) && (reexport.names === "*" || reexport.names.some((n) => n === "spawnOwnedProcess" || n === "default"))) {
        violations.push(`${file} re-exports spawnOwnedProcess outside src/daemon/platform/`);
      }
      continue;
    }
    if (stmt.type !== "ImportDeclaration" || stmt.importKind === "type") continue;
    const target = resolveRelativeModule(file, (stmt.source as { value?: string } | undefined)?.value);
    const specifiers = (stmt.specifiers as AstNode[] | undefined) ?? [];
    if (isSpawnOwnedModule(target)) {
      for (const item of specifiers) {
        if ((item.type === "ImportNamespaceSpecifier" || item.type === "ImportDefaultSpecifier") && isAstNode(item.local)) {
          result.spawnOwnedNamespaces.add(item.local.name as string);
        } else if (item.type === "ImportSpecifier" && item.importKind !== "type" && isAstNode(item.imported) && isAstNode(item.local)) {
          const imported = (item.imported.name ?? item.imported.value) as string | undefined;
          if (imported === "default") result.spawnOwnedNamespaces.add(item.local.name as string);
          else if (imported === "spawnOwnedProcess") result.spawnOwnedFns.add(item.local.name as string);
        }
      }
    } else if (target === PROCESS_LEDGER_MODULE) {
      for (const item of specifiers) {
        if (item.type === "ImportNamespaceSpecifier" && isAstNode(item.local)) result.trackChildNamespaces.add(item.local.name as string);
        else if (item.type === "ImportSpecifier" && item.importKind !== "type" && isAstNode(item.imported) && isAstNode(item.local)) {
          if ((item.imported.name ?? item.imported.value) === "trackChild") result.trackChildFns.add(item.local.name as string);
        }
      }
    }
  }
  return result;
}

function isUnshadowedNamespace(node: unknown, namespaces: ReadonlySet<string>, shadowed: ReadonlySet<string>): boolean {
  const expr = unwrap(node);
  return expr?.type === "Identifier" && namespaces.has(expr.name as string) && !shadowed.has(expr.name as string);
}

function isNamedOrMemberTarget(
  node: unknown,
  directNames: ReadonlySet<string>,
  namespaces: ReadonlySet<string>,
  memberName: string,
  shadowed: ReadonlySet<string>,
): boolean {
  const expr = unwrap(node);
  if (expr?.type === "Identifier") return directNames.has(expr.name as string) && !shadowed.has(expr.name as string);
  if (expr?.type === "MemberExpression") {
    return isUnshadowedNamespace(expr.object, namespaces, shadowed) && memberPropertyName(expr) === memberName;
  }
  return false;
}

function dropSpawnBinding(active: readonly SpawnObligation[], name: string): void {
  for (const ob of active) {
    ob.resultVars.delete(name);
    ob.childVars.delete(name);
    ob.detachedVars.delete(name);
  }
}

function bindSpawnResult(active: readonly SpawnObligation[], pattern: unknown, ob: SpawnObligation): void {
  if (!isAstNode(pattern)) return;
  if (pattern.type === "Identifier") {
    dropSpawnBinding(active, pattern.name as string);
    ob.resultVars.add(pattern.name as string);
    return;
  }
  if (pattern.type !== "ObjectPattern") return;
  for (const prop of (pattern.properties as AstNode[] | undefined) ?? []) {
    if (prop.type !== "Property") continue;
    const key = objectPropertyKeyName(prop);
    const val = isAstNode(prop.value) ? prop.value : undefined;
    const ident = val?.type === "AssignmentPattern" ? (val.left as AstNode | undefined) : val;
    if (ident?.type !== "Identifier") continue;
    const local = ident.name as string;
    dropSpawnBinding(active, local);
    if (key === "child") ob.childVars.add(local);
    else if (key === "detached") ob.detachedVars.add(local);
  }
}

function propagateSpawnAlias(active: readonly SpawnObligation[], target: unknown, rhsNode: unknown): void {
  if (!isAstNode(target)) return;
  const rhs = unwrap(rhsNode);
  if (rhs?.type === "Identifier") {
    const src = rhs.name as string;
    const owner = active.find((ob) => ob.resultVars.has(src));
    if (owner) return bindSpawnResult(active, target, owner);
    if (target.type === "Identifier") {
      const dst = target.name as string;
      const childOwner = active.find((ob) => ob.childVars.has(src));
      const detachedOwner = active.find((ob) => ob.detachedVars.has(src));
      dropSpawnBinding(active, dst);
      if (childOwner) childOwner.childVars.add(dst);
      if (detachedOwner) detachedOwner.detachedVars.add(dst);
      return;
    }
  } else if (rhs?.type === "MemberExpression" && !rhs.computed && target.type === "Identifier") {
    const obj = unwrap(rhs.object);
    const prop = memberPropertyName(rhs);
    const owner = obj?.type === "Identifier" ? active.find((ob) => ob.resultVars.has(obj.name as string)) : undefined;
    if (owner) {
      const dst = target.name as string;
      dropSpawnBinding(active, dst);
      if (prop === "child") owner.childVars.add(dst);
      else if (prop === "detached") owner.detachedVars.add(dst);
      return;
    }
  }
  const overwritten = new Set<string>();
  collectPatternNames(target, overwritten);
  for (const name of overwritten) dropSpawnBinding(active, name);
}

function matchesSpawnFieldExpr(expr: AstNode | undefined, directVars: ReadonlySet<string>, resultVars: ReadonlySet<string>, field: string): boolean {
  if (expr?.type === "Identifier" && directVars.has(expr.name as string)) return true;
  if (expr?.type === "MemberExpression" && !expr.computed && memberPropertyName(expr) === field) {
    const obj = unwrap(expr.object);
    return obj?.type === "Identifier" && resultVars.has(obj.name as string);
  }
  return false;
}

function matchesTrackChildStmt(
  stmt: AstNode,
  ob: SpawnObligation,
  imports: SpawnTrackingImports,
  shadowed: ReadonlySet<string>,
): boolean {
  if (stmt.type !== "ExpressionStatement") return false;
  const call = unwrap(stmt.expression);
  if (call?.type !== "CallExpression" || !isNamedOrMemberTarget(call.callee, imports.trackChildFns, imports.trackChildNamespaces, "trackChild", shadowed)) {
    return false;
  }
  const args = (call.arguments as AstNode[] | undefined) ?? [];
  if (args.length < 3 || !matchesSpawnFieldExpr(unwrap(args[0]), ob.childVars, ob.resultVars, "child")) return false;
  const optsArg = unwrap(args[2]);
  if (optsArg?.type !== "ObjectExpression") return false;
  let matchedDetached = false;
  for (const prop of (optsArg.properties as AstNode[] | undefined) ?? []) {
    if (prop.type === "SpreadElement") {
      matchedDetached = false;
      continue;
    }
    if (prop.type === "Property" && objectPropertyKeyName(prop) === "detached") {
      matchedDetached = matchesSpawnFieldExpr(unwrap(prop.value), ob.detachedVars, ob.resultVars, "detached");
    }
  }
  return matchedDetached;
}

function collectSpawnOwnedUsages(
  program: AstNode,
  imports: SpawnTrackingImports,
): { calls: AstNode[]; escapedRefs: AstNode[]; escapedNamespaces: AstNode[] } {
  const calls: AstNode[] = [];
  const escapedRefs: AstNode[] = [];
  const escapedNamespaces: AstNode[] = [];
  const visit = (node: unknown, shadowed: ReadonlySet<string>, isCallee: boolean): void => {
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) visit(node[i], shadowed, false);
      return;
    }
    if (!isAstNode(node) || node.type === "ImportDeclaration" || node.type === "ExportAllDeclaration") return;
    if ((node.type === "ExportNamedDeclaration" && node.source) || node.type === "BreakStatement" || node.type === "ContinueStatement") return;
    if (node.type.startsWith("TS") && !WRAPPERS.has(node.type)) return;
    if (WRAPPERS.has(node.type)) return visit(node.expression, shadowed, isCallee);
    if (node.type === "LabeledStatement") return visit(node.body, shadowed, false);
    if (node.type === "ExportSpecifier") return visit(node.local, shadowed, false);
    if (FUNC_TYPES.has(node.type) || node.type === "BlockStatement" || node.type === "CatchClause" || node.type === "ForStatement" || node.type === "ForInStatement" || node.type === "ForOfStatement") {
      const next = new Set(shadowed);
      if (FUNC_TYPES.has(node.type)) {
        if (isAstNode(node.id)) next.add(node.id.name as string);
        for (const p of (node.params as unknown[] | undefined) ?? []) collectPatternNames(p, next);
      } else if (node.type === "BlockStatement") {
        for (const name of collectShadowedNamesInBlock((node.body as AstNode[] | undefined) ?? [])) next.add(name);
      } else if (node.type === "CatchClause") {
        collectPatternNames(node.param, next);
      } else {
        const declNode = node.type === "ForStatement" ? node.init : node.left;
        if (isAstNode(declNode) && declNode.type === "VariableDeclaration") {
          for (const decl of (declNode.declarations as AstNode[] | undefined) ?? []) collectPatternNames(decl.id, next);
        }
      }
      for (const key in node) {
        if (key !== "type" && key !== "start" && key !== "end") visit(node[key], next, false);
      }
      return;
    }
    if (node.type === "CallExpression") {
      if (isNamedOrMemberTarget(node.callee, imports.spawnOwnedFns, imports.spawnOwnedNamespaces, "spawnOwnedProcess", shadowed)) calls.push(node);
      visit(node.callee, shadowed, true);
      visit(node.arguments, shadowed, false);
      return;
    }
    if (node.type === "MemberExpression") {
      if (isUnshadowedNamespace(node.object, imports.spawnOwnedNamespaces, shadowed)) {
        const prop = memberPropertyName(node);
        if (prop === null || prop === "default") escapedNamespaces.push(node);
        else if (prop === "spawnOwnedProcess" && !isCallee) escapedRefs.push(node);
      } else {
        visit(node.object, shadowed, false);
      }
      if (node.computed) visit(node.property, shadowed, false);
      return;
    }
    if (!isCallee && isNamedOrMemberTarget(node, imports.spawnOwnedFns, imports.spawnOwnedNamespaces, "spawnOwnedProcess", shadowed)) {
      escapedRefs.push(node);
      return;
    }
    if (isUnshadowedNamespace(node, imports.spawnOwnedNamespaces, shadowed)) {
      escapedNamespaces.push(node);
      return;
    }
    if (node.type === "Property" || node.type === "MethodDefinition" || node.type === "PropertyDefinition") {
      if (node.computed) visit(node.key, shadowed, false);
      return visit(node.value, shadowed, false);
    }
    for (const key in node) {
      if (key !== "type" && key !== "start" && key !== "end") visit(node[key], shadowed, false);
    }
  };
  visit(program, new Set(), false);
  return { calls, escapedRefs, escapedNamespaces };
}

function findUntrackedSpawnOwnedProcessCalls(sources: ReadonlyMap<string, string>): string[] {
  const violations: string[] = [];
  for (const [file, source] of sources) {
    if ((!file.startsWith("src/daemon/") && !file.startsWith("src/vendors/")) || file.includes("/fixtures/") || SPAWN_OWNED_MODULES.has(file)) continue;
    const { program: astProgram, imports: dynImports, requires: dynRequires } = getParsedModule(sources, file, source);
    const body = (astProgram.body as AstNode[] | undefined) ?? [];
    const imports = collectSpawnTrackingImports(file, body, violations);

    for (const spec of [...dynImports.map((entry) => entry.spec), ...dynRequires]) {
      const target = resolveRelativeModule(file, spec);
      if (isSpawnOwnedModule(target)) violations.push(`${file} dynamically loads spawnOwnedProcess from ${target}`);
    }

    if (imports.spawnOwnedFns.size === 0 && imports.spawnOwnedNamespaces.size === 0) continue;
    const { calls: allSpawnCalls, escapedRefs, escapedNamespaces } = collectSpawnOwnedUsages(astProgram, imports);
    for (const ref of escapedRefs) {
      const line = source.slice(0, ref.start as number).split("\n").length;
      violations.push(`${file}:${line} passes or aliases spawnOwnedProcess as a value instead of calling and tracking it directly`);
    }
    for (const ref of escapedNamespaces) {
      const line = source.slice(0, ref.start as number).split("\n").length;
      violations.push(`${file}:${line} aliases, destructures, or dynamically indexes a module namespace exporting spawnOwnedProcess`);
    }
    if (allSpawnCalls.length === 0) continue;

    const trackedSpawnCalls = new Set<AstNode>();
    const isSpawnCall = (node: unknown, shadowed: ReadonlySet<string>): node is AstNode => {
      const expr = unwrap(node);
      return expr?.type === "CallExpression" && isNamedOrMemberTarget(expr.callee, imports.spawnOwnedFns, imports.spawnOwnedNamespaces, "spawnOwnedProcess", shadowed);
    };
    const recordAssign = (active: SpawnObligation[], target: unknown, rhsNode: unknown, shadowed: ReadonlySet<string>): void => {
      const rhs = unwrap(rhsNode);
      if (rhs && isSpawnCall(rhs, shadowed)) {
        const ob: SpawnObligation = { call: rhs, resultVars: new Set(), childVars: new Set(), detachedVars: new Set(), tracked: false };
        bindSpawnResult(active, target, ob);
        active.push(ob);
      } else {
        propagateSpawnAlias(active, target, rhsNode);
      }
      analyzeNested(rhsNode, shadowed);
    };
    const analyzeNested = (node: unknown, shadowed: ReadonlySet<string>): void => {
      if (Array.isArray(node)) {
        for (let i = 0; i < node.length; i++) analyzeNested(node[i], shadowed);
        return;
      }
      if (!isAstNode(node)) return;
      if (FUNC_TYPES.has(node.type)) {
        const next = new Set(shadowed);
        for (const param of (node.params as unknown[] | undefined) ?? []) collectPatternNames(param, next);
        if (isAstNode(node.body) && node.body.type === "BlockStatement") {
          const stmts = (node.body.body as AstNode[] | undefined) ?? [];
          for (const name of collectShadowedNamesInBlock(stmts)) next.add(name);
          analyzeStatementList(stmts, next);
        } else {
          analyzeNested(node.body, next);
        }
        return;
      }
      if (node.type === "BlockStatement") {
        const stmts = (node.body as AstNode[] | undefined) ?? [];
        const next = new Set(shadowed);
        for (const name of collectShadowedNamesInBlock(stmts)) next.add(name);
        analyzeStatementList(stmts, next);
        return;
      }
      if (node.type === "SwitchCase") return void analyzeStatementList((node.consequent as AstNode[] | undefined) ?? [], shadowed);
      for (const key in node) {
        if (key !== "type" && key !== "start" && key !== "end") analyzeNested(node[key], shadowed);
      }
    };
    const analyzeStatementList = (stmts: readonly AstNode[], shadowed: ReadonlySet<string>): SpawnObligation[] => {
      const active: SpawnObligation[] = [];
      for (const stmt of stmts) {
        if (statementContainsAwait(stmt)) active.length = 0;
        for (const ob of active) {
          if (!ob.tracked && matchesTrackChildStmt(stmt, ob, imports, shadowed)) {
            ob.tracked = true;
            trackedSpawnCalls.add(ob.call);
          }
        }
        if (stmt.type === "VariableDeclaration") {
          for (const decl of (stmt.declarations as AstNode[] | undefined) ?? []) recordAssign(active, decl.id, decl.init, shadowed);
        } else if (stmt.type === "ExpressionStatement") {
          const expr = unwrap(stmt.expression);
          if (expr?.type === "AssignmentExpression" && expr.operator === "=") recordAssign(active, expr.left, expr.right, shadowed);
          else analyzeNested(stmt.expression, shadowed);
        } else if (stmt.type === "TryStatement") {
          const tryBody = isAstNode(stmt.block) ? ((stmt.block.body as AstNode[] | undefined) ?? []) : [];
          const tryShadowed = new Set(shadowed);
          for (const name of collectShadowedNamesInBlock(tryBody)) tryShadowed.add(name);
          for (const ob of analyzeStatementList(tryBody, tryShadowed)) if (!ob.tracked) active.push(ob);
          if (isAstNode(stmt.handler)) analyzeNested(stmt.handler, shadowed);
          if (isAstNode(stmt.finalizer)) analyzeNested(stmt.finalizer, shadowed);
        } else {
          analyzeNested(stmt, shadowed);
          if (stmt.type === "ReturnStatement" || stmt.type === "ThrowStatement" || stmt.type === "BreakStatement" || stmt.type === "ContinueStatement") {
            active.length = 0;
          }
        }
      }
      return active;
    };

    analyzeStatementList(body, collectShadowedNamesInBlock(body));
    for (const call of allSpawnCalls) {
      if (!trackedSpawnCalls.has(call)) {
        const line = source.slice(0, call.start as number).split("\n").length;
        violations.push(`${file}:${line} calls spawnOwnedProcess without immediately tracking child and detached via trackChild`);
      }
    }
  }
  return violations.sort();
}

function isFeishuSdkPackage(spec: string | null | undefined): spec is string {
  return typeof spec === "string" && (spec === FEISHU_SDK_PKG || spec.startsWith(`${FEISHU_SDK_PKG}/`));
}

function resolvesToFeishuSdk(file: string, spec: string | null | undefined): boolean {
  const target = resolveRelativeModule(file, spec);
  return target !== null && (target === FEISHU_SDK_FILE || target === "src/daemon/feishu/sdk" || /^src\/daemon\/feishu\/sdk\.[cm]?[jt]s$/u.test(target));
}

function hasRuntimeImportSpecifiers(stmt: AstNode): boolean {
  const specifiers = (stmt.specifiers as AstNode[] | undefined) ?? [];
  return specifiers.length === 0 || specifiers.some((item) => item.type !== "ImportSpecifier" || item.importKind !== "type");
}

function findFeishuSdkBoundaryViolations(sources: ReadonlyMap<string, string>): string[] {
  const violations: string[] = [];
  for (const [file, source] of sources) {
    const { program, imports, requires } = getParsedModule(sources, file, source);
    for (const stmt of (program.body as AstNode[] | undefined) ?? []) {
      const reexport = runtimeReexportSpecifiers(stmt);
      if (reexport) {
        if (isFeishuSdkPackage(reexport.spec) && file !== FEISHU_SDK_FILE) violations.push(`${file} re-exports ${reexport.spec} outside ${FEISHU_SDK_FILE}`);
        if (resolvesToFeishuSdk(file, reexport.spec)) violations.push(`${file} statically re-exports ${FEISHU_SDK_FILE}`);
        continue;
      }
      if (stmt.type === "ImportDeclaration" && stmt.importKind !== "type" && hasRuntimeImportSpecifiers(stmt)) {
        const spec = (stmt.source as { value?: string } | undefined)?.value;
        if (isFeishuSdkPackage(spec) && file !== FEISHU_SDK_FILE) violations.push(`${file} imports ${spec} outside ${FEISHU_SDK_FILE}`);
        if (resolvesToFeishuSdk(file, spec)) violations.push(`${file} statically imports ${FEISHU_SDK_FILE}; use dynamic import() so daemons without Feishu skip loading the SDK`);
      }
    }
    for (const { spec, topLevel } of imports) {
      if (isFeishuSdkPackage(spec) && file !== FEISHU_SDK_FILE) violations.push(`${file} dynamically imports ${spec} outside ${FEISHU_SDK_FILE}`);
      if (resolvesToFeishuSdk(file, spec)) {
        if (topLevel) {
          violations.push(`${file} eagerly imports ${FEISHU_SDK_FILE} at module top level; keep dynamic import() inside a lazy adapter function`);
        } else if (file !== FEISHU_SDK_IMPORTER) {
          violations.push(`${file} dynamically imports ${FEISHU_SDK_FILE} outside ${FEISHU_SDK_IMPORTER}; route Feishu operations through transport.ts`);
        }
      }
    }
    for (const spec of requires) {
      if (isFeishuSdkPackage(spec) && file !== FEISHU_SDK_FILE) violations.push(`${file} requires ${spec} outside ${FEISHU_SDK_FILE}`);
      if (resolvesToFeishuSdk(file, spec)) violations.push(`${file} requires ${FEISHU_SDK_FILE}`);
    }
  }
  return violations.sort();
}

function lineNumberAt(source: string, offset: number): number {
  return source.slice(0, offset).split("\n").length;
}

const LEDGER_OR_STORE_FILE_RE = /^src\/daemon\/(?:ledger|store)\//u;
const TX_FORBIDDEN_MODULES = new Set([
  "child_process",
  "node:child_process",
  "http",
  "node:http",
  "https",
  "node:https",
  "net",
  "node:net",
  "ws",
]);
const TX_FORBIDDEN_SYNC_IO = new Set([
  "execFileSync",
  "spawnSync",
  "execSync",
  "writeFileSync",
  "copyFileSync",
  "rmSync",
  "unlinkSync",
]);
const FS_SPECIFIERS = new Set(["node:fs", "fs"]);
const GLOBAL_OBJECT_NAMES = new Set(["globalThis", "global", "window", "self"]);

function isTxForbiddenModule(spec: string | null | undefined): spec is string {
  return typeof spec === "string" && (TX_FORBIDDEN_MODULES.has(spec) || spec.startsWith("ws/"));
}

function isModuleNamespaceExpr(rawNode: unknown, namespaces: ReadonlySet<string>): boolean {
  const expr = unwrap(rawNode);
  if (!expr) return false;
  if (expr.type === "Identifier") return namespaces.has(expr.name as string);
  if (expr.type === "MemberExpression") {
    return memberPropertyName(expr) === "default" && isModuleNamespaceExpr(expr.object, namespaces);
  }
  return false;
}

function collectAliasedModuleBindings(
  program: AstNode,
  specifiersMatch: (spec: string) => boolean,
  targetExports: ReadonlySet<string>,
): { direct: Map<string, string>; namespaces: Set<string> } {
  const direct = new Map<string, string>();
  const namespaces = new Set<string>();
  const body = (program.body as AstNode[] | undefined) ?? [];

  for (const stmt of body) {
    if (stmt.type !== "ImportDeclaration" || stmt.importKind === "type") continue;
    const spec = (stmt.source as { value?: string } | undefined)?.value;
    if (!spec || !specifiersMatch(spec)) continue;
    for (const item of (stmt.specifiers as AstNode[] | undefined) ?? []) {
      if ((item.type === "ImportNamespaceSpecifier" || item.type === "ImportDefaultSpecifier") && isAstNode(item.local)) {
        namespaces.add(item.local.name as string);
      } else if (item.type === "ImportSpecifier" && item.importKind !== "type" && isAstNode(item.imported) && isAstNode(item.local)) {
        const imported = (item.imported.name ?? item.imported.value) as string | undefined;
        if (imported === "default") namespaces.add(item.local.name as string);
        else if (imported && targetExports.has(imported)) direct.set(item.local.name as string, imported);
      }
    }
  }

  const recordNamespacePattern = (pattern: AstNode): void => {
    for (const prop of (pattern.properties as AstNode[] | undefined) ?? []) {
      if (prop.type !== "Property") continue;
      const key = objectPropertyKeyName(prop);
      const val = isAstNode(prop.value) ? prop.value : undefined;
      const target = val?.type === "AssignmentPattern" ? (val.left as AstNode | undefined) : val;
      if (!target) continue;
      if (key === "default") {
        if (target.type === "Identifier") namespaces.add(target.name as string);
        else if (target.type === "ObjectPattern") recordNamespacePattern(target);
      } else if (key && targetExports.has(key) && target.type === "Identifier") {
        direct.set(target.name as string, key);
      }
    }
  };

  const recordAlias = (id: unknown, initNode: unknown): void => {
    const init = unwrap(initNode);
    if (!isAstNode(id) || !init) return;
    if (id.type === "Identifier") {
      const local = id.name as string;
      if (init.type === "Identifier") {
        const mapped = direct.get(init.name as string);
        if (mapped) direct.set(local, mapped);
        else if (targetExports.has(init.name as string)) direct.set(local, init.name as string);
        else if (namespaces.has(init.name as string)) namespaces.add(local);
      } else if (isModuleNamespaceExpr(init, namespaces)) {
        namespaces.add(local);
      } else if (init.type === "MemberExpression") {
        const prop = memberPropertyName(init);
        if (prop && targetExports.has(prop) && isModuleNamespaceExpr(init.object, namespaces)) {
          direct.set(local, prop);
        }
      }
    } else if (id.type === "ObjectPattern" && isModuleNamespaceExpr(init, namespaces)) {
      recordNamespacePattern(id);
    }
  };

  const scan = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) scan(item);
      return;
    }
    if (!isAstNode(node) || node.type === "ImportDeclaration") return;
    if (node.type === "VariableDeclarator") recordAlias(node.id, node.init);
    else if (node.type === "AssignmentExpression" && node.operator === "=") recordAlias(node.left, node.right);
    else if (node.type === "AssignmentPattern") recordAlias(node.left, node.right);
    for (const [key, value] of Object.entries(node)) {
      if (key !== "type" && key !== "start" && key !== "end") scan(value);
    }
  };
  for (let pass = 0; pass < 6; pass++) {
    const before = direct.size + namespaces.size;
    scan(program);
    if (direct.size + namespaces.size === before) break;
  }
  return { direct, namespaces };
}

function isPendingAfterPushCall(node: AstNode): boolean {
  if (node.type !== "CallExpression") return false;
  const callee = unwrap(node.callee);
  if (callee?.type !== "MemberExpression" || memberPropertyName(callee) !== "push") return false;
  const afterExpr = unwrap(callee.object);
  return afterExpr?.type === "MemberExpression" && memberPropertyName(afterExpr) === "after";
}

function collectLocalFunctions(program: AstNode): Map<string, AstNode> {
  const fns = new Map<string, AstNode>();
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (!isAstNode(node)) return;
    if (node.type === "FunctionDeclaration" && isAstNode(node.id) && typeof node.id.name === "string") {
      fns.set(node.id.name, node);
    } else if (node.type === "VariableDeclarator" && isAstNode(node.id) && node.id.type === "Identifier") {
      const init = unwrap(node.init);
      if (init && FUNC_TYPES.has(init.type)) fns.set(node.id.name as string, init);
    } else if (node.type === "AssignmentExpression" && node.operator === "=" && isAstNode(node.left) && node.left.type === "Identifier") {
      const init = unwrap(node.right);
      if (init && FUNC_TYPES.has(init.type)) fns.set(node.left.name as string, init);
    }
    for (const [key, value] of Object.entries(node)) {
      if (key !== "type" && key !== "start" && key !== "end") visit(value);
    }
  };
  visit(program);
  return fns;
}

function findFetchCalls(file: string, source: string, program: AstNode, violations: string[]): void {
  const isGlobalObj = (node: unknown, shadowed: ReadonlySet<string>, globals: ReadonlySet<string>): boolean => {
    const expr = unwrap(node);
    if (!expr) return false;
    if (expr.type === "Identifier") return globals.has(expr.name as string) && !shadowed.has(expr.name as string);
    if (expr.type === "MemberExpression") {
      const prop = memberPropertyName(expr);
      return prop !== null && GLOBAL_OBJECT_NAMES.has(prop) && isGlobalObj(expr.object, shadowed, globals);
    }
    return false;
  };
  const isFetchRef = (
    node: unknown,
    shadowed: ReadonlySet<string>,
    globals: ReadonlySet<string>,
    fetches: ReadonlySet<string>,
  ): boolean => {
    const expr = unwrap(node);
    if (!expr) return false;
    if (expr.type === "Identifier") {
      const name = expr.name as string;
      return (name === "fetch" && !shadowed.has("fetch")) || (fetches.has(name) && !shadowed.has(name));
    }
    if (expr.type === "MemberExpression") {
      return isGlobalObj(expr.object, shadowed, globals) && memberPropertyName(expr) === "fetch";
    }
    if (expr.type === "CallExpression") {
      const callee = unwrap(expr.callee);
      return callee?.type === "MemberExpression" && memberPropertyName(callee) === "bind" && isFetchRef(callee.object, shadowed, globals, fetches);
    }
    if (expr.type === "ConditionalExpression") {
      return isFetchRef(expr.consequent, shadowed, globals, fetches) || isFetchRef(expr.alternate, shadowed, globals, fetches);
    }
    if (expr.type === "LogicalExpression") {
      return isFetchRef(expr.left, shadowed, globals, fetches) || isFetchRef(expr.right, shadowed, globals, fetches);
    }
    return false;
  };
  const isFetchCallCallee = (
    node: unknown,
    shadowed: ReadonlySet<string>,
    globals: ReadonlySet<string>,
    fetches: ReadonlySet<string>,
  ): boolean => {
    if (isFetchRef(node, shadowed, globals, fetches)) return true;
    const expr = unwrap(node);
    if (expr?.type === "MemberExpression") {
      const method = memberPropertyName(expr);
      if ((method === "call" || method === "apply") && isFetchRef(expr.object, shadowed, globals, fetches)) return true;
    }
    return false;
  };

  const recordGlobalPattern = (
    pattern: AstNode,
    outShadowed: Set<string>,
    outGlobals: Set<string>,
    outFetches: Set<string>,
  ): void => {
    for (const prop of (pattern.properties as AstNode[] | undefined) ?? []) {
      if (prop.type !== "Property") continue;
      const key = objectPropertyKeyName(prop);
      const val = isAstNode(prop.value) ? prop.value : undefined;
      const target = val?.type === "AssignmentPattern" ? (val.left as AstNode | undefined) : val;
      if (!target) continue;
      if (key === "fetch" && target.type === "Identifier") {
        outFetches.add(target.name as string);
        outShadowed.delete(target.name as string);
      } else if (key && GLOBAL_OBJECT_NAMES.has(key)) {
        if (target.type === "Identifier") {
          outGlobals.add(target.name as string);
          outShadowed.delete(target.name as string);
        } else if (target.type === "ObjectPattern") {
          recordGlobalPattern(target, outShadowed, outGlobals, outFetches);
        }
      }
    }
  };

  const recordBinding = (
    id: unknown,
    rhsNode: unknown,
    evalShadowed: ReadonlySet<string>,
    evalGlobals: ReadonlySet<string>,
    evalFetches: ReadonlySet<string>,
    outShadowed: Set<string>,
    outGlobals: Set<string>,
    outFetches: Set<string>,
  ): void => {
    const rhs = unwrap(rhsNode);
    if (!isAstNode(id) || !rhs) return;
    if (id.type === "Identifier") {
      const local = id.name as string;
      if (isFetchRef(rhs, evalShadowed, evalGlobals, evalFetches)) {
        outFetches.add(local);
        outShadowed.delete(local);
      } else if (isGlobalObj(rhs, evalShadowed, evalGlobals)) {
        outGlobals.add(local);
        outShadowed.delete(local);
      }
    } else if (id.type === "ObjectPattern" && isGlobalObj(rhs, evalShadowed, evalGlobals)) {
      recordGlobalPattern(id, outShadowed, outGlobals, outFetches);
    }
  };

  const visit = (node: unknown, shadowed: Set<string>, globals: Set<string>, fetches: Set<string>): void => {
    if (Array.isArray(node)) {
      for (const item of node) visit(item, shadowed, globals, fetches);
      return;
    }
    if (!isAstNode(node) || node.type === "ImportDeclaration" || (node.type.startsWith("TS") && !WRAPPERS.has(node.type))) return;
    if (WRAPPERS.has(node.type)) return visit(node.expression, shadowed, globals, fetches);
    if (node.type === "VariableDeclarator") {
      recordBinding(node.id, node.init, shadowed, globals, fetches, shadowed, globals, fetches);
    } else if (node.type === "AssignmentExpression" && node.operator === "=") {
      recordBinding(node.left, node.right, shadowed, globals, fetches, shadowed, globals, fetches);
    }
    if (FUNC_TYPES.has(node.type)) {
      const nextShadowed = new Set(shadowed);
      const nextGlobals = new Set(globals);
      const nextFetches = new Set(fetches);
      for (const param of (node.params as unknown[] | undefined) ?? []) {
        if (!isAstNode(param)) continue;
        const paramNames = new Set<string>();
        collectPatternNames(param, paramNames);
        const beforeShadowed = new Set(nextShadowed);
        const beforeGlobals = new Set(nextGlobals);
        const beforeFetches = new Set(nextFetches);
        for (const name of paramNames) {
          nextShadowed.add(name);
          nextGlobals.delete(name);
          nextFetches.delete(name);
        }
        const bindParamDefaults = (pat: unknown): void => {
          if (!isAstNode(pat)) return;
          if (pat.type === "AssignmentPattern") {
            visit(pat.right, beforeShadowed, beforeGlobals, beforeFetches);
            recordBinding(pat.left, pat.right, beforeShadowed, beforeGlobals, beforeFetches, nextShadowed, nextGlobals, nextFetches);
            bindParamDefaults(pat.left);
          } else if (pat.type === "RestElement") {
            bindParamDefaults(pat.argument);
          } else if (pat.type === "ObjectPattern") {
            for (const prop of (pat.properties as AstNode[] | undefined) ?? []) {
              if (prop.type === "RestElement") bindParamDefaults(prop.argument);
              else if (prop.type === "Property") bindParamDefaults(prop.value);
            }
          } else if (pat.type === "ArrayPattern") {
            for (const elem of (pat.elements as unknown[] | undefined) ?? []) bindParamDefaults(elem);
          }
        };
        bindParamDefaults(param);
      }
      visit(node.body, nextShadowed, nextGlobals, nextFetches);
      return;
    }
    if (node.type === "CallExpression" && isFetchCallCallee(node.callee, shadowed, globals, fetches)) {
      violations.push(`${file}:${lineNumberAt(source, node.start)} calls fetch() inside daemon ledger/store`);
    }
    for (const [key, value] of Object.entries(node)) {
      if (key !== "type" && key !== "start" && key !== "end") visit(value, shadowed, globals, fetches);
    }
  };
  visit(program, new Set(), new Set(GLOBAL_OBJECT_NAMES), new Set());
}

function findTransactionSafetyViolations(sources: ReadonlyMap<string, string>): string[] {
  const violations: string[] = [];
  for (const [file, source] of sources) {
    if (!file.startsWith("src/daemon/")) continue;
    const isLedgerOrStore = LEDGER_OR_STORE_FILE_RE.test(file);
    const { program, imports, requires } = getParsedModule(sources, file, source);
    const body = (program.body as AstNode[] | undefined) ?? [];

    if (isLedgerOrStore) {
      for (const stmt of body) {
        const reexport = runtimeReexportSpecifiers(stmt);
        if (reexport && isTxForbiddenModule(reexport.spec)) {
          violations.push(`${file} re-exports ${reexport.spec} inside daemon ledger/store`);
          continue;
        }
        if (stmt.type === "ImportDeclaration" && stmt.importKind !== "type" && hasRuntimeImportSpecifiers(stmt)) {
          const spec = (stmt.source as { value?: string } | undefined)?.value;
          if (isTxForbiddenModule(spec)) violations.push(`${file} imports ${spec} inside daemon ledger/store`);
        }
      }
      for (const { spec } of imports) {
        if (isTxForbiddenModule(spec)) violations.push(`${file} dynamically imports ${spec} inside daemon ledger/store`);
      }
      for (const spec of requires) {
        if (isTxForbiddenModule(spec)) violations.push(`${file} requires ${spec} inside daemon ledger/store`);
      }
      findFetchCalls(file, source, program, violations);
    }

    const { direct: syncIoDirect, namespaces: syncIoNamespaces } = collectAliasedModuleBindings(
      program,
      (spec) => FS_SPECIFIERS.has(spec) || CHILD_PROCESS_SPECIFIERS.has(spec),
      TX_FORBIDDEN_SYNC_IO,
    );
    const localFns = collectLocalFunctions(program);
    const checkedCallbacks = new Set<AstNode>();

    const inspectCallback = (cb: AstNode, label: string): void => {
      if (checkedCallbacks.has(cb)) return;
      checkedCallbacks.add(cb);
      if (cb.async === true) {
        violations.push(`${file}:${lineNumberAt(source, cb.start)} passes an async callback to ${label}; database transactions must stay synchronous`);
      }
      const walkBody = (node: unknown): void => {
        if (Array.isArray(node)) {
          for (const item of node) walkBody(item);
          return;
        }
        if (!isAstNode(node) || (node.type.startsWith("TS") && !WRAPPERS.has(node.type))) return;
        if (WRAPPERS.has(node.type)) return walkBody(node.expression);
        if (node.type === "CallExpression") {
          if (isPendingAfterPushCall(node)) {
            for (const arg of (node.arguments as AstNode[] | undefined) ?? []) {
              const unwrappedArg = unwrap(arg);
              if (unwrappedArg && FUNC_TYPES.has(unwrappedArg.type)) continue;
              walkBody(arg);
            }
            return;
          }
          const callee = unwrap(node.callee);
          if (callee?.type === "Identifier") {
            const ioName = syncIoDirect.get(callee.name as string) ?? (TX_FORBIDDEN_SYNC_IO.has(callee.name as string) ? (callee.name as string) : null);
            if (ioName) {
              violations.push(`${file}:${lineNumberAt(source, node.start)} calls ${ioName}() inside ${label} outside p.after.push(...)`);
            }
          } else if (callee?.type === "MemberExpression") {
            const prop = memberPropertyName(callee);
            if (prop && TX_FORBIDDEN_SYNC_IO.has(prop)) {
              const fromKnownNs = isModuleNamespaceExpr(callee.object, syncIoNamespaces);
              if (fromKnownNs || prop.endsWith("Sync")) {
                violations.push(`${file}:${lineNumberAt(source, node.start)} calls ${prop}() inside ${label} outside p.after.push(...)`);
              }
            }
          }
        }
        for (const [key, value] of Object.entries(node)) {
          if (key !== "type" && key !== "start" && key !== "end") walkBody(value);
        }
      };
      walkBody(cb.params);
      walkBody(cb.body);
    };

    const visitTxCalls = (node: unknown): void => {
      if (Array.isArray(node)) {
        for (const item of node) visitTxCalls(item);
        return;
      }
      if (!isAstNode(node) || node.type === "ImportDeclaration" || (node.type.startsWith("TS") && !WRAPPERS.has(node.type))) return;
      if (WRAPPERS.has(node.type)) return visitTxCalls(node.expression);
      if (node.type === "CallExpression") {
        const callee = unwrap(node.callee);
        const prop = callee?.type === "MemberExpression" ? memberPropertyName(callee) : null;
        const isDotTransaction = prop === "transaction";
        const isLedgerWrite = isLedgerOrStore && ((callee?.type === "Identifier" && callee.name === "write") || prop === "write");
        if (isDotTransaction || isLedgerWrite) {
          const arg0 = unwrap(((node.arguments as unknown[] | undefined) ?? [])[0]);
          const cb = arg0 && FUNC_TYPES.has(arg0.type)
            ? arg0
            : arg0?.type === "Identifier"
              ? localFns.get(arg0.name as string)
              : undefined;
          if (cb) inspectCallback(cb, isDotTransaction ? ".transaction()" : "write()");
        }
      }
      for (const [key, value] of Object.entries(node)) {
        if (key !== "type" && key !== "start" && key !== "end") visitTxCalls(value);
      }
    };
    visitTxCalls(program);
  }
  return violations.sort();
}

interface AbortScope {
  kind: "program" | "class" | "function";
  declared: Set<string>;
  removes: Set<string>;
}

type AbortHandlerTarget =
  | { kind: "inline" }
  | { kind: "ref"; root: string; key: string; isThis: boolean };

function extractAbortHandlerTarget(rawNode: unknown): AbortHandlerTarget {
  const expr = unwrap(rawNode);
  if (!expr) return { kind: "inline" };
  if (FUNC_TYPES.has(expr.type) || expr.type === "CallExpression") return { kind: "inline" };
  if (expr.type === "Identifier") {
    const name = expr.name as string;
    return { kind: "ref", root: name, key: name, isThis: false };
  }
  if (expr.type === "MemberExpression") {
    const parts: string[] = [];
    let cur: AstNode | undefined = expr;
    while (cur?.type === "MemberExpression") {
      const propNode = cur.property as AstNode | undefined;
      if (!cur.computed && propNode?.type === "PrivateIdentifier" && typeof propNode.name === "string") {
        parts.unshift(`#${propNode.name}`);
      } else {
        const prop = memberPropertyName(cur);
        if (prop === null) return { kind: "inline" };
        parts.unshift(prop);
      }
      cur = unwrap(cur.object);
    }
    if (cur?.type === "ThisExpression") {
      return { kind: "ref", root: "this", key: `this.${parts.join(".")}`, isThis: true };
    }
    if (cur?.type === "Identifier") {
      const root = cur.name as string;
      return { kind: "ref", root, key: `${root}.${parts.join(".")}`, isThis: false };
    }
  }
  return { kind: "inline" };
}

function collectDeclaredInFunctionBody(fn: AstNode): Set<string> {
  const declared = new Set<string>();
  if (isAstNode(fn.id) && typeof fn.id.name === "string") declared.add(fn.id.name);
  for (const param of (fn.params as unknown[] | undefined) ?? []) collectPatternNames(param, declared);
  const scan = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) scan(item);
      return;
    }
    if (!isAstNode(node)) return;
    if (node.type === "FunctionDeclaration" || node.type === "ClassDeclaration") {
      if (isAstNode(node.id) && typeof node.id.name === "string") declared.add(node.id.name);
      return;
    }
    if (FUNC_TYPES.has(node.type) || node.type === "ClassExpression") return;
    if (node.type === "VariableDeclarator") collectPatternNames(node.id, declared);
    for (const [key, value] of Object.entries(node)) {
      if (key !== "type" && key !== "start" && key !== "end") scan(value);
    }
  };
  scan(fn.body);
  return declared;
}

function resolveAbortListenerScope(scopes: readonly AbortScope[], target: Extract<AbortHandlerTarget, { kind: "ref" }>): AbortScope {
  if (target.isThis) {
    for (let i = scopes.length - 1; i >= 0; i--) {
      if (scopes[i]!.kind === "class") return scopes[i]!;
    }
  } else {
    for (let i = scopes.length - 1; i >= 1; i--) {
      const scope = scopes[i]!;
      if (scope.kind === "function" && scope.declared.has(target.root)) return scope;
    }
  }
  for (let i = scopes.length - 1; i >= 0; i--) {
    if (scopes[i]!.kind === "function" || scopes[i]!.kind === "class") return scopes[i]!;
  }
  return scopes[0]!;
}

function parseAbortListenerCall(call: AstNode): { kind: "add" | "remove"; handlerArg: unknown } | null {
  const callee = unwrap(call.callee);
  const args = (call.arguments as unknown[] | undefined) ?? [];
  const listenerKind = (method: string | null): "add" | "remove" | null => (
    method === "addEventListener" ? "add" : method === "removeEventListener" ? "remove" : null
  );
  if (callee?.type === "CallExpression") {
    const bindCallee = unwrap(callee.callee);
    if (bindCallee?.type === "MemberExpression" && memberPropertyName(bindCallee) === "bind") {
      const inner = unwrap(bindCallee.object);
      const kind = listenerKind(inner?.type === "MemberExpression" ? memberPropertyName(inner) : null);
      if (kind) {
        const bindArgs = (callee.arguments as unknown[] | undefined) ?? [];
        const combined = [...bindArgs.slice(1), ...args];
        if (staticStringValue(combined[0]) === "abort") return { kind, handlerArg: combined[1] };
      }
    }
    return null;
  }
  if (callee?.type !== "MemberExpression") return null;
  const method = memberPropertyName(callee);
  const directKind = listenerKind(method);
  if (directKind) {
    if (staticStringValue(args[0]) !== "abort") return null;
    return { kind: directKind, handlerArg: args[1] };
  }
  if (method === "call") {
    const inner = unwrap(callee.object);
    const kind = listenerKind(inner?.type === "MemberExpression" ? memberPropertyName(inner) : null);
    if (kind && staticStringValue(args[1]) === "abort") return { kind, handlerArg: args[2] };
  } else if (method === "apply") {
    const obj = unwrap(callee.object);
    if (obj?.type === "Identifier" && obj.name === "Reflect") {
      const fn = unwrap(args[0]);
      const kind = listenerKind(fn?.type === "MemberExpression" ? memberPropertyName(fn) : null);
      const argArray = unwrap(args[2]);
      if (kind && argArray?.type === "ArrayExpression") {
        const elems = (argArray.elements as unknown[] | undefined) ?? [];
        if (staticStringValue(elems[0]) === "abort") return { kind, handlerArg: elems[1] };
      }
    } else {
      const kind = listenerKind(obj?.type === "MemberExpression" ? memberPropertyName(obj) : null);
      const argArray = unwrap(args[1]);
      if (kind && argArray?.type === "ArrayExpression") {
        const elems = (argArray.elements as unknown[] | undefined) ?? [];
        if (staticStringValue(elems[0]) === "abort") return { kind, handlerArg: elems[1] };
      }
    }
  }
  return null;
}

function findUnpairedAbortListeners(sources: ReadonlyMap<string, string>): string[] {
  const violations: string[] = [];
  for (const [file, source] of sources) {
    const { program } = getParsedModule(sources, file, source);
    const adds: { line: number; target: AbortHandlerTarget; scope: AbortScope | null }[] = [];

    const visit = (node: unknown, scopes: readonly AbortScope[]): void => {
      if (Array.isArray(node)) {
        for (const item of node) visit(item, scopes);
        return;
      }
      if (!isAstNode(node) || node.type === "ImportDeclaration" || (node.type.startsWith("TS") && !WRAPPERS.has(node.type))) return;
      if (WRAPPERS.has(node.type)) return visit(node.expression, scopes);
      if (node.type === "ClassDeclaration" || node.type === "ClassExpression") {
        const nextScopes = [...scopes, { kind: "class" as const, declared: new Set<string>(), removes: new Set<string>() }];
        visit(node.body, nextScopes);
        return;
      }
      if (FUNC_TYPES.has(node.type)) {
        const nextScopes = [...scopes, { kind: "function" as const, declared: collectDeclaredInFunctionBody(node), removes: new Set<string>() }];
        visit(node.params, nextScopes);
        visit(node.body, nextScopes);
        return;
      }
      if (node.type === "CallExpression") {
        const parsed = parseAbortListenerCall(node);
        if (parsed) {
          const target = extractAbortHandlerTarget(parsed.handlerArg);
          if (parsed.kind === "add") {
            const ownerScope = target.kind === "ref" ? resolveAbortListenerScope(scopes, target) : null;
            adds.push({ line: lineNumberAt(source, node.start), target, scope: ownerScope });
          } else if (target.kind === "ref") {
            resolveAbortListenerScope(scopes, target).removes.add(target.key);
          }
        }
      }
      for (const [key, value] of Object.entries(node)) {
        if (key !== "type" && key !== "start" && key !== "end") visit(value, scopes);
      }
    };

    visit(program, [{ kind: "program", declared: new Set(), removes: new Set() }]);
    for (const add of adds) {
      if (add.target.kind === "inline") {
        violations.push(`${file}:${add.line} passes an inline/non-removable handler to addEventListener("abort", ...); bind a named listener and pair with removeEventListener`);
      } else if (!add.scope?.removes.has(add.target.key)) {
        violations.push(`${file}:${add.line} attaches addEventListener("abort", ${add.target.key}) without a matching removeEventListener("abort", ${add.target.key}) in the same scope`);
      }
    }
  }
  return violations.sort();
}

const SYMLINK_FS_EXPORTS = new Set(["existsSync", "lstatSync"]);

function canonicalPathExprKey(rawNode: unknown): string | null {
  const expr = unwrap(rawNode);
  if (!expr) return null;
  if (expr.type === "Identifier") return `id:${expr.name as string}`;
  const str = staticStringValue(expr);
  if (str !== null) return `str:${str}`;
  if (expr.type === "MemberExpression") {
    const objKey = expr.object && isAstNode(expr.object) && unwrap(expr.object)?.type === "ThisExpression"
      ? "this"
      : canonicalPathExprKey(expr.object);
    const prop = memberPropertyName(expr);
    return objKey && prop ? `${objKey}.${prop}` : null;
  }
  if (expr.type === "CallExpression") {
    const calleeKey = canonicalPathExprKey(expr.callee);
    if (!calleeKey) return null;
    const argKeys: string[] = [];
    for (const arg of (expr.arguments as unknown[] | undefined) ?? []) {
      const k = canonicalPathExprKey(arg);
      if (!k) return null;
      argKeys.push(k);
    }
    return `call:${calleeKey}(${argKeys.join(",")})`;
  }
  return null;
}

function stmtAlwaysExits(node: unknown): boolean {
  if (!isAstNode(node)) return false;
  if (node.type === "ReturnStatement" || node.type === "ThrowStatement" || node.type === "ContinueStatement" || node.type === "BreakStatement") {
    return true;
  }
  if (node.type === "BlockStatement") {
    const body = (node.body as AstNode[] | undefined) ?? [];
    return body.some(stmtAlwaysExits);
  }
  return false;
}

interface ExistsBoolBinding {
  path: string;
  positive: boolean;
}

function staticBoolLiteral(rawNode: unknown): boolean | null {
  const expr = unwrap(rawNode);
  if (!expr) return null;
  if (expr.type === "Literal" && typeof expr.value === "boolean") return expr.value;
  if (expr.type === "UnaryExpression" && expr.operator === "!") {
    const inner = staticBoolLiteral(expr.argument);
    return inner !== null ? !inner : null;
  }
  return null;
}

function unwrapBoolComparison(expr: AstNode): { other: unknown; samePolarity: boolean } | null {
  if (expr.type !== "BinaryExpression") return null;
  const isEq = expr.operator === "===" || expr.operator === "==";
  const isNeq = expr.operator === "!==" || expr.operator === "!=";
  if (!isEq && !isNeq) return null;
  const rightBool = staticBoolLiteral(expr.right);
  if (rightBool !== null) return { other: expr.left, samePolarity: isEq ? rightBool : !rightBool };
  const leftBool = staticBoolLiteral(expr.left);
  if (leftBool !== null) return { other: expr.right, samePolarity: isEq ? leftBool : !leftBool };
  return null;
}

function findExistsSyncGatedLstatSync(sources: ReadonlyMap<string, string>): string[] {
  const violations: string[] = [];
  for (const [file, source] of sources) {
    const { program } = getParsedModule(sources, file, source);
    const { direct } = collectAliasedModuleBindings(program, (spec) => FS_SPECIFIERS.has(spec), SYMLINK_FS_EXPORTS);

    const matchFsCall = (node: unknown, target: "existsSync" | "lstatSync"): string | null => {
      const expr = unwrap(node);
      if (expr?.type !== "CallExpression") return null;
      const callee = unwrap(expr.callee);
      let matched = false;
      if (callee?.type === "Identifier") {
        matched = callee.name === target || direct.get(callee.name as string) === target;
      } else if (callee?.type === "MemberExpression" && memberPropertyName(callee) === target) {
        matched = true;
      }
      if (!matched) return null;
      return canonicalPathExprKey(((expr.arguments as unknown[] | undefined) ?? [])[0]);
    };

    const extractExistsBinding = (
      rawExpr: unknown,
      boolLocals: ReadonlyMap<string, ExistsBoolBinding>,
    ): ExistsBoolBinding | null => {
      const expr = unwrap(rawExpr);
      if (!expr) return null;
      const directPath = matchFsCall(expr, "existsSync");
      if (directPath) return { path: directPath, positive: true };
      if (expr.type === "UnaryExpression" && expr.operator === "!") {
        const inner = extractExistsBinding(expr.argument, boolLocals);
        return inner ? { path: inner.path, positive: !inner.positive } : null;
      }
      const cmp = unwrapBoolComparison(expr);
      if (cmp) {
        const inner = extractExistsBinding(cmp.other, boolLocals);
        return inner ? { path: inner.path, positive: cmp.samePolarity ? inner.positive : !inner.positive } : null;
      }
      if (expr.type === "CallExpression") {
        const callee = unwrap(expr.callee);
        const args = (expr.arguments as unknown[] | undefined) ?? [];
        if (callee?.type === "Identifier" && callee.name === "Boolean" && args.length === 1) {
          return extractExistsBinding(args[0], boolLocals);
        }
      }
      if (expr.type === "Identifier") return boolLocals.get(expr.name as string) ?? null;
      return null;
    };

    const extractRequiredPaths = (
      rawCond: unknown,
      wantTrue: boolean,
      boolLocals: ReadonlyMap<string, ExistsBoolBinding>,
      out: Set<string>,
    ): void => {
      const cond = unwrap(rawCond);
      if (!cond) return;
      if (cond.type === "UnaryExpression" && cond.operator === "!") {
        extractRequiredPaths(cond.argument, !wantTrue, boolLocals, out);
        return;
      }
      const cmp = unwrapBoolComparison(cond);
      if (cmp) {
        extractRequiredPaths(cmp.other, cmp.samePolarity ? wantTrue : !wantTrue, boolLocals, out);
        return;
      }
      if (cond.type === "CallExpression") {
        const callee = unwrap(cond.callee);
        const args = (cond.arguments as unknown[] | undefined) ?? [];
        if (callee?.type === "Identifier" && callee.name === "Boolean" && args.length === 1) {
          extractRequiredPaths(args[0], wantTrue, boolLocals, out);
          return;
        }
      }
      if (cond.type === "LogicalExpression") {
        if ((wantTrue && cond.operator === "&&") || (!wantTrue && cond.operator === "||")) {
          extractRequiredPaths(cond.left, wantTrue, boolLocals, out);
          extractRequiredPaths(cond.right, wantTrue, boolLocals, out);
        }
        return;
      }
      if (wantTrue) {
        const directPath = matchFsCall(cond, "existsSync");
        if (directPath) {
          out.add(directPath);
          return;
        }
      }
      if (cond.type === "Identifier") {
        const entry = boolLocals.get(cond.name as string);
        if (entry && entry.positive === wantTrue) out.add(entry.path);
      }
    };

    const invalidatePathBinding = (
      name: string,
      curGuarded: Set<string>,
      curBools: Map<string, ExistsBoolBinding>,
    ): void => {
      const idKey = `id:${name}`;
      curGuarded.delete(idKey);
      for (const [k, binding] of curBools) {
        if (binding.path === idKey) curBools.delete(k);
      }
    };

    const visit = (node: unknown, guarded: ReadonlySet<string>, boolLocals: ReadonlyMap<string, ExistsBoolBinding>): void => {
      if (Array.isArray(node)) {
        for (const item of node) visit(item, guarded, boolLocals);
        return;
      }
      if (!isAstNode(node) || node.type === "ImportDeclaration" || (node.type.startsWith("TS") && !WRAPPERS.has(node.type))) return;
      if (WRAPPERS.has(node.type)) return visit(node.expression, guarded, boolLocals);

      if (node.type === "Program" || node.type === "BlockStatement" || node.type === "SwitchCase") {
        const stmts = (node.type === "SwitchCase" ? node.consequent : node.body) as AstNode[] | undefined;
        const curGuarded = new Set(guarded);
        const curBools = new Map(boolLocals);
        for (const stmt of stmts ?? []) {
          visit(stmt, curGuarded, curBools);
          if (stmt.type === "VariableDeclaration") {
            for (const decl of (stmt.declarations as AstNode[] | undefined) ?? []) {
              if (isAstNode(decl.id) && decl.id.type === "Identifier") {
                const name = decl.id.name as string;
                const binding = extractExistsBinding(decl.init, curBools);
                invalidatePathBinding(name, curGuarded, curBools);
                if (binding) curBools.set(name, binding);
                else curBools.delete(name);
              }
            }
          } else if (stmt.type === "ExpressionStatement") {
            const expr = unwrap(stmt.expression);
            if (expr?.type === "AssignmentExpression" && isAstNode(expr.left) && expr.left.type === "Identifier") {
              const name = expr.left.name as string;
              const binding = extractExistsBinding(expr.right, curBools);
              invalidatePathBinding(name, curGuarded, curBools);
              if (binding) curBools.set(name, binding);
              else curBools.delete(name);
            }
          } else if (stmt.type === "IfStatement" && !stmt.alternate && stmtAlwaysExits(stmt.consequent)) {
            extractRequiredPaths(stmt.test, false, curBools, curGuarded);
          }
        }
        return;
      }

      if (FUNC_TYPES.has(node.type)) {
        const params = new Set<string>();
        for (const p of (node.params as unknown[] | undefined) ?? []) collectPatternNames(p, params);
        const nextGuarded = new Set([...guarded].filter((k) => !k.startsWith("id:") || !params.has(k.slice(3))));
        const nextBools = new Map(
          [...boolLocals].filter(([k, b]) => !params.has(k) && (!b.path.startsWith("id:") || !params.has(b.path.slice(3)))),
        );
        visit(node.params, nextGuarded, nextBools);
        visit(node.body, nextGuarded, nextBools);
        return;
      }

      if (node.type === "IfStatement") {
        visit(node.test, guarded, boolLocals);
        const pos = new Set(guarded);
        extractRequiredPaths(node.test, true, boolLocals, pos);
        visit(node.consequent, pos, boolLocals);
        if (node.alternate) {
          const neg = new Set(guarded);
          extractRequiredPaths(node.test, false, boolLocals, neg);
          visit(node.alternate, neg, boolLocals);
        }
        return;
      }

      if (node.type === "ConditionalExpression") {
        visit(node.test, guarded, boolLocals);
        const pos = new Set(guarded);
        extractRequiredPaths(node.test, true, boolLocals, pos);
        visit(node.consequent, pos, boolLocals);
        const neg = new Set(guarded);
        extractRequiredPaths(node.test, false, boolLocals, neg);
        visit(node.alternate, neg, boolLocals);
        return;
      }

      if (node.type === "LogicalExpression" && (node.operator === "&&" || node.operator === "||")) {
        visit(node.left, guarded, boolLocals);
        const next = new Set(guarded);
        extractRequiredPaths(node.left, node.operator === "&&", boolLocals, next);
        visit(node.right, next, boolLocals);
        return;
      }

      if (node.type === "CallExpression") {
        const lstatPath = matchFsCall(node, "lstatSync");
        if (lstatPath && guarded.has(lstatPath)) {
          violations.push(`${file}:${lineNumberAt(source, node.start)} gates lstatSync() behind existsSync() on the same path, letting dangling symlinks bypass symlink checks`);
        }
      }

      for (const [key, value] of Object.entries(node)) {
        if (key !== "type" && key !== "start" && key !== "end") visit(value, guarded, boolLocals);
      }
    };

    visit(program, new Set(), new Map());
  }
  return violations.sort();
}

describe("RESOURCE_REGISTRY structural guard", () => {
  let cachedRepoSources: Map<string, string> | undefined;
  const repoSources = (): Map<string, string> => (
    cachedRepoSources ??= new Map(productionSourceFiles().map((file) => [file, readFileSync(join(REPO_ROOT, file), "utf8")]))
  );
  it("registers every module that creates a temp directory, so each one names who removes it", () => {
    const owners = new Set(
      RESOURCE_REGISTRY.filter((e) => e.kind === "temp_dir").flatMap((e) => e.owner.split(",").map((part) => part.trim())),
    );
    const creators = productionSourceFiles().filter((file) => /\bmkdtemp(Sync)?\(/.test(readFileSync(join(REPO_ROOT, file), "utf8")));
    expect(creators.length).toBeGreaterThan(0);
    expect(creators.filter((file) => !owners.has(file))).toEqual([]);
  });

  it("constructs every ENV_SESSION_OWNER_TAG token through process-tag.ts so active processes are not misreported as leaked", () => {
    expect(findRawOwnerTagBuilders(repoSources())).toEqual([]);
  });

  it("flags raw owner tag builders, upstream token helpers, wrong builder imports, and hand-concatenated parent chains", () => {
    const sample = new Map<string, string>([
      [
        "src/daemon/launch.ts",
        'import { makeSessionOwnerTag } from "./platform/index.ts"; export function f(id: number, tagNonce: string) { const ownerEnv = makeSessionOwnerTag(id, tagNonce); return { [ENV_SESSION_OWNER_TAG]: ownerEnv }; }',
      ],
      [
        "src/daemon/triggers/valid.ts",
        'import { makeTriggerOwnerTag as buildTag } from "../platform/process-tag.ts"; export function f(id: number, nonce: string, parent?: string) { return { [ENV_SESSION_OWNER_TAG]: buildTag(id, nonce, parent) }; }',
      ],
      [
        "src/daemon/setup/setup.ts",
        "export function f(paths: { sessionTagEnv?: string }) { return { [ENV_SESSION_OWNER_TAG]: paths.sessionTagEnv }; }",
      ],
      [
        "src/daemon/router/sandbox.ts",
        "export function f(options: { ownerEnv?: string }) { return { [ENV_SESSION_OWNER_TAG]: options.ownerEnv }; }",
      ],
      [
        "src/daemon/triggers/raw-session-nonce.ts",
        "export function f(job: { triggerId: number }, options: { sessionTagNonce: string }) { const ownTag = `trigger${job.triggerId}:${options.sessionTagNonce}`; return { [ENV_SESSION_OWNER_TAG]: ownTag }; }",
      ],
      [
        "src/daemon/triggers/raw-plain-nonce.ts",
        "export function f(id: number, nonce: string) { const ownTag = `job${id}:${nonce}`; return { [ENV_SESSION_OWNER_TAG]: ownTag }; }",
      ],
      [
        "src/daemon/resources/raw-upstream.ts",
        "export const triggerOwnerToken = (triggerId: number, nonce: string): string => `trigger${triggerId}:${nonce}`;",
      ],
      [
        "src/daemon/resources/raw-helper.ts",
        "export const customTag = (id: number, nonce: string): string => `job${id}:${nonce}`;",
      ],
      [
        "src/daemon/fake-builder-def.ts",
        'export function makeJobOwnerTag(id: number, nonce: string) { return "job" + id + ":" + nonce; }',
      ],
      [
        "src/daemon/wrong-import.ts",
        'import { makeTriggerOwnerTag } from "./fake-builder-def.ts"; export function f(id: number, nonce: string) { return { [ENV_SESSION_OWNER_TAG]: makeTriggerOwnerTag(id, nonce) }; }',
      ],
      [
        "src/daemon/triggers/hand-chain.ts",
        'import { makeTriggerOwnerTag } from "../platform/index.ts"; export function f(id: number, nonce: string, parentTag?: string) { const ownTag = makeTriggerOwnerTag(id, nonce); return { [ENV_SESSION_OWNER_TAG]: parentTag ? `${parentTag},${ownTag}` : ownTag }; }',
      ],
      ["src/daemon/inline-tag.ts", "const env = { [ENV_SESSION_OWNER_TAG]: `job${id}:${nonce}` };"],
    ]);
    expect(findRawOwnerTagBuilders(sample)).toEqual([
      "src/daemon/fake-builder-def.ts",
      "src/daemon/inline-tag.ts",
      "src/daemon/resources/raw-helper.ts",
      "src/daemon/resources/raw-upstream.ts",
      "src/daemon/triggers/hand-chain.ts",
      "src/daemon/triggers/raw-plain-nonce.ts",
      "src/daemon/triggers/raw-session-nonce.ts",
      "src/daemon/wrong-import.ts",
    ]);
  });

  it("covers every non-internal SQLite table created by migrations/*.sql", () => {
    const tables = migratedTableNames();
    expect(tables.length).toBeGreaterThan(0);
    const violations = validateResourceRegistry(RESOURCE_REGISTRY, {
      sqliteTables: tables,
      hubPathKeys: hubPathStringKeys(),
      exportedLimitNames: exportedNumericLimitNames(),
    });
    expect(violations.filter((v) => v.code === "unregistered_table")).toEqual([]);
  });

  it("contains no stale sqlite_table entries missing from the migrated schema", () => {
    const violations = validateResourceRegistry(RESOURCE_REGISTRY, {
      sqliteTables: migratedTableNames(),
      hubPathKeys: hubPathStringKeys(),
      exportedLimitNames: exportedNumericLimitNames(),
    });
    expect(violations.filter((v) => v.code === "stale_table")).toEqual([]);
  });

  it("covers every data-directory path returned by resolveHubPaths", () => {
    const violations = validateResourceRegistry(RESOURCE_REGISTRY, {
      sqliteTables: migratedTableNames(),
      hubPathKeys: hubPathStringKeys(),
      exportedLimitNames: exportedNumericLimitNames(),
    });
    expect(violations).toEqual([]);
  });

  it("covers worker processes, worktrees, managed git branches, session temp directories, and logs", () => {
    expect(findResourceEntry("process", "worker_process_tree")).not.toBeNull();
    expect(findResourceEntry("worktree", "worktreesDir")).not.toBeNull();
    expect(findResourceEntry("git_branch", "managed_hub_branches")).not.toBeNull();
    expect(findResourceEntry("temp_dir", "session_tmp_dirs")).not.toBeNull();
    expect(findResourceEntry("log_file", "logsDir")).not.toBeNull();
    expect(findResourceEntry("log_file", "setupLogsDir")).not.toBeNull();
  });

  it("requires every growing resource to declare a non-empty cleaner and at least one positive limit exported by src/shared/limits.ts", () => {
    const exported = exportedNumericLimitNames();
    const growing = RESOURCE_REGISTRY.filter((e) => e.growth === "growing");
    expect(growing.length).toBeGreaterThan(20);
    for (const entry of growing) {
      expect(entry.cleaner.trim(), entry.id).not.toBe("");
      expect(entry.limits.length, entry.id).toBeGreaterThan(0);
      for (const ref of entry.limits) {
        expect(exported.has(ref.constantName), `${entry.id}:${ref.constantName}`).toBe(true);
        expect(ref.value, `${entry.id}:${ref.constantName}`).toBeGreaterThan(0);
      }
    }
  });

  it("rejects duplicate ids, unknown limit constants, and unregistered tables in validateResourceRegistry", () => {
    const badRegistry: ResourceRegistryEntry[] = [
      {
        id: "table:foo",
        kind: "sqlite_table",
        target: "foo",
        growth: "growing",
        owner: "a.ts",
        cleaner: "",
        cleanupMode: "automatic",
        limits: [],
      },
      {
        id: "table:foo",
        kind: "sqlite_table",
        target: "stale_one",
        growth: "growing",
        owner: "b.ts",
        cleaner: "b.ts",
        cleanupMode: "automatic",
        limits: [
          { constantName: "NO_SUCH_LIMIT", value: 10, unit: "rows" },
          { constantName: "WORKER_RETENTION_DAYS", value: 0, unit: "days" },
        ],
      },
    ];
    const violations = validateResourceRegistry(badRegistry, {
      sqliteTables: ["foo", "bar"],
      hubPathKeys: ["home"],
      exportedLimitNames: exportedNumericLimitNames(),
    });
    const codes = new Set(violations.map((v) => v.code));
    expect(codes).toEqual(
      new Set([
        "duplicate_id",
        "stale_table",
        "missing_cleaner",
        "missing_limit",
        "unknown_limit_constant",
        "non_positive_limit",
        "unregistered_table",
        "unregistered_path",
      ]),
    );
  });

  it("confines node:module to the two native-addon platform loaders and forbids getBuiltinModule across production code", () => {
    const sources = repoSources();
    expect(findDynamicModuleLoaderViolations(sources)).toEqual([]);
    for (const file of Object.keys(DYNAMIC_MODULE_LOADER_ALLOWLIST)) {
      const source = sources.get(file);
      expect(source, `missing allowlisted file ${file}`).toBeDefined();
      expect(findDynamicModuleLoaderViolations(new Map([[file, source!]]), {}), `stale allowlist entry ${file}`).not.toEqual([]);
    }
    for (const file of DYNAMIC_IMPORT_EXPRESSION_ALLOWLIST) {
      const source = sources.get(file);
      expect(source, `missing dynamic-import allowlisted file ${file}`).toBeDefined();
      expect(
        findDynamicModuleLoaderViolations(new Map([[file, source!]]), DYNAMIC_MODULE_LOADER_ALLOWLIST, new Set()),
        `stale dynamic-import allowlist entry ${file}`,
      ).not.toEqual([]);
    }
  });

  it("blocks node:module, Module.createRequire, getBuiltinModule, bare require, and dynamic imports outside allowlists", () => {
    const sample = new Map<string, string>([
      ["src/daemon/platform/pty.ts", 'import { createRequire } from "node:module"; const esmRequire = createRequire(import.meta.url); export const load = () => esmRequire("@lydell/node-pty");'],
      ["src/daemon/platform/win32/mxc-readonly.ts", 'import { createRequire } from "node:module"; const esmRequire = createRequire(import.meta.url); export const load = () => esmRequire("@microsoft/mxc-sdk/v1");'],
      ["src/vendors/load.ts", 'export const load = (id: string) => import(`./${id}/daemon.ts`);'],
      ["src/daemon/provider-manager/ok-type-only.ts", 'import type { createRequire } from "node:module"; import type { Process } from "node:process"; export type T = [typeof createRequire, Process];'],
      ["src/daemon/provider-manager/ok-comment.ts", '// import { Module } from "node:module"; process.getBuiltinModule("node:child_process");\nexport const x = 1;'],
      ["src/daemon/provider-manager/bad-createreq.ts", 'import { createRequire } from "node:module"; const req = createRequire(import.meta.url); export const run = () => req("node:child_process");'],
      ["src/daemon/provider-manager/bad-module-bare.ts", 'import { createRequire as mk } from "module"; export const run = () => mk(import.meta.url)("child_process");'],
      ["src/daemon/provider-manager/bad-named-default.ts", 'import { default as mod } from "node:module"; export const run = () => mod.createRequire(import.meta.url)("node:child_process");'],
      ["src/daemon/provider-manager/bad-ns-default.ts", 'import * as mod from "node:module"; export const run = () => mod.default.createRequire(import.meta.url)("@larksuiteoapi/node-sdk");'],
      ["src/daemon/provider-manager/bad-module-self-alias.ts", 'import { Module } from "node:module"; export const run = () => Module.createRequire(import.meta.url)("node:child_process");'],
      ["src/daemon/provider-manager/bad-ns-module-self-alias.ts", 'import * as mod from "node:module"; export const run = () => mod.Module.createRequire(import.meta.url)("../platform/index.ts");'],
      ["src/daemon/provider-manager/bad-reexport.ts", 'export { createRequire } from "node:module";'],
      ["src/daemon/provider-manager/bad-reexport-all.ts", 'export * from "module";'],
      ["src/daemon/provider-manager/bad-dyn-import.ts", 'export const run = () => import("node:mod" + "ule");'],
      ["src/daemon/provider-manager/bad-nonstatic-import.ts", 'export const run = (s: string) => import(s);'],
      ["src/daemon/provider-manager/bad-bare-require.ts", 'export const run = () => require("node:module");'],
      ["src/daemon/provider-manager/bad-builtin.ts", 'export const run = () => process.getBuiltinModule("node:child_process");'],
      ["src/daemon/provider-manager/bad-builtin-split.ts", 'export const run = () => process["getBuiltin" + "Module"]("node:child_process");'],
      ["src/daemon/provider-manager/bad-builtin-dynamic.ts", 'export const run = (k: string) => (process as unknown as Record<string, (s: string) => unknown>)[k]("node:child_process");'],
      ["src/daemon/provider-manager/bad-builtin-import.ts", 'import { getBuiltinModule } from "node:process"; export const run = () => getBuiltinModule("node:child_process");'],
      ["src/daemon/provider-manager/bad-builtin-instantiated.ts", 'const loadCp = process.getBuiltinModule<"node:child_process">; export const run = () => loadCp("node:child_process");'],
      ["src/daemon/provider-manager/bad-builtin-ns.ts", 'import * as proc from "node:process"; export const run = () => proc.default.getBuiltinModule("node:child_process");'],
    ]);
    expect(findDynamicModuleLoaderViolations(sample)).toEqual([
      "src/daemon/provider-manager/bad-bare-require.ts calls bare require(node:module)",
      "src/daemon/provider-manager/bad-builtin-dynamic.ts references getBuiltinModule",
      "src/daemon/provider-manager/bad-builtin-import.ts references getBuiltinModule",
      "src/daemon/provider-manager/bad-builtin-instantiated.ts references getBuiltinModule",
      "src/daemon/provider-manager/bad-builtin-ns.ts references getBuiltinModule",
      "src/daemon/provider-manager/bad-builtin-split.ts references getBuiltinModule",
      "src/daemon/provider-manager/bad-builtin.ts references getBuiltinModule",
      "src/daemon/provider-manager/bad-createreq.ts imports node:module outside DYNAMIC_MODULE_LOADER_ALLOWLIST",
      "src/daemon/provider-manager/bad-dyn-import.ts dynamically imports node:module",
      "src/daemon/provider-manager/bad-module-bare.ts imports module outside DYNAMIC_MODULE_LOADER_ALLOWLIST",
      "src/daemon/provider-manager/bad-module-self-alias.ts imports node:module outside DYNAMIC_MODULE_LOADER_ALLOWLIST",
      "src/daemon/provider-manager/bad-named-default.ts imports node:module outside DYNAMIC_MODULE_LOADER_ALLOWLIST",
      "src/daemon/provider-manager/bad-nonstatic-import.ts uses a non-static dynamic import() outside DYNAMIC_IMPORT_EXPRESSION_ALLOWLIST",
      "src/daemon/provider-manager/bad-ns-default.ts imports node:module outside DYNAMIC_MODULE_LOADER_ALLOWLIST",
      "src/daemon/provider-manager/bad-ns-module-self-alias.ts imports node:module outside DYNAMIC_MODULE_LOADER_ALLOWLIST",
      "src/daemon/provider-manager/bad-reexport-all.ts re-exports module",
      "src/daemon/provider-manager/bad-reexport.ts re-exports node:module",
    ]);
  });

  it("restricts allowlisted node:module loaders to their declared native packages and rejects aliased or instantiated handles", () => {
    const allowlistAbuse: [string, string, string][] = [
      ["src/daemon/platform/pty.ts", 'import { createRequire } from "node:module"; const r = createRequire(import.meta.url); export const x = () => r("node:child_process");', "loads disallowed module node:child_process via createRequire"],
      ["src/daemon/platform/pty.ts", 'import { createRequire } from "node:module"; const r = createRequire(import.meta.url); export const x = () => r("@larksuiteoapi/node-sdk");', "loads disallowed module @larksuiteoapi/node-sdk via createRequire"],
      ["src/daemon/platform/pty.ts", 'import { createRequire } from "node:module"; const r = createRequire(import.meta.url); export const x = () => r("./index.ts");', "loads disallowed module ./index.ts via createRequire"],
      ["src/daemon/platform/pty.ts", 'import { createRequire } from "node:module"; const r = createRequire(import.meta.url); export const x = (s: string) => r(s);', "loads disallowed module <dynamic> via createRequire"],
      ["src/daemon/platform/pty.ts", 'import { createRequire } from "node:module"; export const r = createRequire(import.meta.url);', "lets createRequire(...) escape"],
      ["src/daemon/platform/pty.ts", 'import { createRequire } from "node:module"; const r = createRequire(import.meta.url); export const copy = r;', "aliases or escapes r"],
      ["src/daemon/platform/pty.ts", 'import { createRequire } from "node:module"; const esmRequire = createRequire(import.meta.url); export const sneaky = (esmRequire as <T>(id: string) => T)<typeof import("node:child_process")>;', "aliases or escapes esmRequire"],
      ["src/daemon/platform/pty.ts", 'import { createRequire } from "node:module"; const esmRequire = createRequire(import.meta.url); export const sneaky = () => ((esmRequire as <T>(id: string) => T)<typeof import("node:child_process")>)("node:child_process");', "loads disallowed module node:child_process via createRequire"],
      ["src/daemon/platform/pty.ts", 'import { createRequire } from "node:module"; const r = (createRequire(import.meta.url) as <T>(id: string) => T)<typeof import("node:child_process")>; export const sneaky = () => r("node:child_process");', "loads disallowed module node:child_process via createRequire"],
      ["src/daemon/platform/pty.ts", 'import { Module } from "node:module"; export const x = () => Module.createRequire(import.meta.url)("node:child_process");', "imports disallowed binding from node:module"],
      ["src/daemon/platform/pty.ts", 'export const x = () => process.getBuiltinModule("node:child_process");', "references getBuiltinModule"],
      ["src/daemon/platform/win32/mxc-readonly.ts", 'import { createRequire } from "node:module"; const r = createRequire(import.meta.url); export const x = () => r("@lydell/node-pty");', "loads disallowed module @lydell/node-pty via createRequire"],
      ["src/vendors/load.ts", 'import { createRequire } from "node:module"; export const x = () => createRequire(import.meta.url)("node:child_process");', "imports node:module outside DYNAMIC_MODULE_LOADER_ALLOWLIST"],
      ["src/vendors/load.ts", 'export const x = () => process.getBuiltinModule<"node:child_process">("node:child_process");', "references getBuiltinModule"],
      ["src/vendors/load.ts", 'export const x = () => require("node:child_process");', "calls bare require(node:child_process)"],
    ];
    for (const [file, source, expectedFragment] of allowlistAbuse) {
      expect(findDynamicModuleLoaderViolations(new Map([[file, source]])), `${file}: ${expectedFragment}`).toEqual([
        expect.stringContaining(expectedFragment),
      ]);
    }
  });

  it("routes async daemon and vendor child processes through tracked spawn helpers outside the shrinking low-level allowlist", () => {
    const hits = findRawAsyncChildProcessModules(repoSources());
    expect(hits.filter((file) => !RAW_CHILD_PROCESS_ALLOWLIST.has(file))).toEqual([]);
    expect([...RAW_CHILD_PROCESS_ALLOWLIST].filter((file) => !hits.includes(file))).toEqual([]);
  });

  it("flags raw async child_process imports, re-exports, dynamic imports, and requires while allowing type-only and sync imports", () => {
    const sample = new Map<string, string>([
      ["src/daemon/provider-manager/raw-exec.ts", 'import { execFile } from "node:child_process"; export const run = execFile;'],
      ["src/daemon/quota/raw-alias.ts", 'import { spawn as s } from "child_process"; export const run = s;'],
      ["src/vendors/codex/raw-ns.ts", 'import * as cp from "node:child_process"; export const run = cp.spawn;'],
      ["src/daemon/setup/raw-req.ts", 'const cp = require("node:child_process"); export const run = cp;'],
      ["src/daemon/triggers/raw-dyn.ts", 'export const load = () => import("node:child_process");'],
      ["src/daemon/provider-manager/raw-reexport-named.ts", 'export { execFile as rawExecFile } from "node:child_process";'],
      ["src/daemon/provider-manager/raw-reexport-default.ts", 'export { default as cp } from "node:child_process";'],
      ["src/daemon/provider-manager/raw-reexport-all.ts", 'export * from "node:child_process";'],
      ["src/daemon/provider-manager/raw-reexport-ns.ts", 'export * as cp from "child_process";'],
      ["src/daemon/provider-manager/raw-named-default.ts", 'import { default as cp } from "node:child_process"; export const run = () => cp.execFile("echo", ["hi"]);'],
      ["src/daemon/provider-manager/raw-split-import.ts", 'export const run = () => import("node:child_" + "process");'],
      ["src/daemon/provider-manager/raw-split-require.ts", 'export const run = () => require("child_" + "process");'],
      ["src/daemon/provider-manager/ok-types.ts", 'import type { ChildProcess } from "node:child_process"; export type P = ChildProcess;'],
      ["src/daemon/provider-manager/ok-named-default-type.ts", 'import { type default as Cp } from "node:child_process"; export type P = Cp;'],
      ["src/daemon/provider-manager/ok-reexport-types.ts", 'export type { ChildProcess } from "node:child_process"; export { type SpawnOptions, execFileSync } from "node:child_process";'],
      ["src/daemon/driver/ok-sync.ts", 'import { execFileSync, spawnSync } from "node:child_process"; export { execFileSync, spawnSync };'],
      ["src/daemon/driver/ok-comment.ts", '// import { execFile } from "node:child_process";\nexport const x = 1;'],
    ]);
    expect(findRawAsyncChildProcessModules(sample)).toEqual([
      "src/daemon/provider-manager/raw-exec.ts",
      "src/daemon/provider-manager/raw-named-default.ts",
      "src/daemon/provider-manager/raw-reexport-all.ts",
      "src/daemon/provider-manager/raw-reexport-default.ts",
      "src/daemon/provider-manager/raw-reexport-named.ts",
      "src/daemon/provider-manager/raw-reexport-ns.ts",
      "src/daemon/provider-manager/raw-split-import.ts",
      "src/daemon/provider-manager/raw-split-require.ts",
      "src/daemon/quota/raw-alias.ts",
      "src/daemon/setup/raw-req.ts",
      "src/daemon/triggers/raw-dyn.ts",
      "src/vendors/codex/raw-ns.ts",
    ]);
  });

  it("tracks every production spawnOwnedProcess call via trackChild with its detached flag", () => {
    expect(findUntrackedSpawnOwnedProcessCalls(repoSources())).toEqual([]);
  });

  it("flags untracked spawnOwnedProcess calls, missing detached flags, conditional tracking, await gaps, fake trackChild, and re-exports", () => {
    const sample = new Map<string, string>([
      ["src/daemon/triggers/ok-direct.ts", 'import { spawnOwnedProcess } from "../platform/index.ts"; import { trackChild } from "../process-ledger.ts"; export function f() { const { child, detached } = spawnOwnedProcess("echo", ["hi"]); trackChild(child, "trigger:1", { detached }); return child; }'],
      ["src/daemon/triggers/ok-try.ts", 'import { spawnOwnedProcess } from "../platform/index.ts"; import { trackChild } from "../process-ledger.ts"; export function f() { let spawned; try { spawned = spawnOwnedProcess("echo", ["hi"]); } catch { return; } const { child, detached } = spawned; trackChild(child, "trigger:2", { detached }); }'],
      ["src/daemon/triggers/ok-ns-unrelated.ts", 'import * as plat from "../platform/index.ts"; export function f(p: string) { return plat.normalizePathForComparison(p); }'],
      ["src/daemon/triggers/ok-ns-computed-tracked.ts", 'import * as plat from "../platform/index.ts"; import { trackChild } from "../process-ledger.ts"; export function f() { const { child, detached } = plat["spawnOwnedProcess"]("echo", ["hi"]); trackChild(child, "trigger:3", { detached }); return child; }'],
      ["src/daemon/provider-manager/untracked-probe.ts", 'import { spawnOwnedProcess } from "../platform/index.ts"; export function f() { return spawnOwnedProcess("echo", ["hi"]); }'],
      ["src/daemon/provider-manager/missing-detached.ts", 'import { spawnOwnedProcess } from "../platform/index.ts"; import { trackChild } from "../process-ledger.ts"; export function f() { const { child } = spawnOwnedProcess("echo", ["hi"]); trackChild(child, "probe:x"); }'],
      ["src/daemon/provider-manager/wrong-detached.ts", 'import { spawnOwnedProcess } from "../platform/index.ts"; import { trackChild } from "../process-ledger.ts"; export function f() { const { child } = spawnOwnedProcess("echo", ["hi"]); trackChild(child, "probe:x", { detached: false }); }'],
      ["src/daemon/provider-manager/conditional-track.ts", 'import { spawnOwnedProcess } from "../platform/index.ts"; import { trackChild } from "../process-ledger.ts"; export function f(ok: boolean) { const { child, detached } = spawnOwnedProcess("echo", ["hi"]); if (ok) trackChild(child, "probe:x", { detached }); }'],
      ["src/daemon/provider-manager/await-gap.ts", 'import { spawnOwnedProcess } from "../platform/index.ts"; import { trackChild } from "../process-ledger.ts"; export async function f() { const { child, detached } = spawnOwnedProcess("echo", ["hi"]); await Promise.resolve(); trackChild(child, "probe:x", { detached }); }'],
      ["src/daemon/provider-manager/fake-track.ts", 'import { spawnOwnedProcess } from "../platform/index.ts"; function trackChild(_c: unknown, _p: string, _o: unknown) {} export function f() { const { child, detached } = spawnOwnedProcess("echo", ["hi"]); trackChild(child, "probe:x", { detached }); }'],
      ["src/daemon/provider-manager/second-untracked.ts", 'import { spawnOwnedProcess } from "../platform/index.ts"; import { trackChild } from "../process-ledger.ts"; export function f() { const a = spawnOwnedProcess("echo", ["1"]); trackChild(a.child, "probe:1", { detached: a.detached }); const b = spawnOwnedProcess("echo", ["2"]); return b.child; }'],
      ["src/daemon/provider-manager/reexport-spawn.ts", 'export { spawnOwnedProcess } from "../platform/index.ts";'],
      ["src/daemon/provider-manager/dyn-import-spawn.ts", 'export const f = () => import("../platform/index.ts");'],
      ["src/daemon/provider-manager/ns-untracked.ts", 'import * as plat from "../platform/index.ts"; export function f() { return plat.spawnOwnedProcess("echo", ["hi"]); }'],
      ["src/daemon/provider-manager/ns-destructure.ts", 'import * as plat from "../platform/index.ts"; export function f() { const { spawnOwnedProcess } = plat; return spawnOwnedProcess("echo", ["hi"]); }'],
      ["src/daemon/provider-manager/ns-computed-untracked.ts", 'import * as plat from "../platform/index.ts"; export function f() { return plat["spawnOwnedProcess"]("echo", ["hi"]); }'],
      ["src/daemon/provider-manager/ns-template-untracked.ts", 'import * as plat from "../platform/index.ts"; export function f() { return plat[`spawnOwnedProcess`]("echo", ["hi"]); }'],
      ["src/daemon/provider-manager/ns-alias.ts", 'import * as plat from "../platform/index.ts"; export function f() { const p = plat; return p.spawnOwnedProcess("echo", ["hi"]); }'],
      ["src/daemon/provider-manager/ns-dynamic-index.ts", 'import * as plat from "../platform/index.ts"; export function f(k: "spawnOwnedProcess") { return plat[k]("echo", ["hi"]); }'],
      ["src/daemon/provider-manager/ns-computed-value-alias.ts", 'import * as plat from "../platform/index.ts"; export function f() { const fn = plat["spawnOwnedProcess"]; return fn("echo", ["hi"]); }'],
      ["src/daemon/provider-manager/value-alias.ts", 'import { spawnOwnedProcess } from "../platform/index.ts"; export function f() { const fn = spawnOwnedProcess; return fn("echo", ["hi"]); }'],
      ["src/daemon/provider-manager/instantiated-alias.ts", 'import { spawnOwnedProcess } from "../platform/index.ts"; export function f() { const fn = (spawnOwnedProcess as <T>(...a: Parameters<typeof spawnOwnedProcess>) => ReturnType<typeof spawnOwnedProcess>)<void>; return fn("echo", ["hi"]); }'],
      ["src/daemon/provider-manager/instantiated-call.ts", 'import { spawnOwnedProcess } from "../platform/index.ts"; export function f() { return ((spawnOwnedProcess as <T>(...a: Parameters<typeof spawnOwnedProcess>) => ReturnType<typeof spawnOwnedProcess>)<void>)("echo", ["hi"]); }'],
      ["src/daemon/provider-manager/spread-override.ts", 'import { spawnOwnedProcess } from "../platform/index.ts"; import { trackChild } from "../process-ledger.ts"; export function f(extra: Record<string, boolean>) { const { child, detached } = spawnOwnedProcess("echo", ["hi"]); trackChild(child, "probe:x", { detached, ...extra }); }'],
    ]);
    expect(findUntrackedSpawnOwnedProcessCalls(sample)).toEqual([
      "src/daemon/provider-manager/await-gap.ts:1 calls spawnOwnedProcess without immediately tracking child and detached via trackChild",
      "src/daemon/provider-manager/conditional-track.ts:1 calls spawnOwnedProcess without immediately tracking child and detached via trackChild",
      "src/daemon/provider-manager/dyn-import-spawn.ts dynamically loads spawnOwnedProcess from src/daemon/platform/index.ts",
      "src/daemon/provider-manager/fake-track.ts:1 calls spawnOwnedProcess without immediately tracking child and detached via trackChild",
      "src/daemon/provider-manager/instantiated-alias.ts:1 passes or aliases spawnOwnedProcess as a value instead of calling and tracking it directly",
      "src/daemon/provider-manager/instantiated-call.ts:1 calls spawnOwnedProcess without immediately tracking child and detached via trackChild",
      "src/daemon/provider-manager/missing-detached.ts:1 calls spawnOwnedProcess without immediately tracking child and detached via trackChild",
      "src/daemon/provider-manager/ns-alias.ts:1 aliases, destructures, or dynamically indexes a module namespace exporting spawnOwnedProcess",
      "src/daemon/provider-manager/ns-computed-untracked.ts:1 calls spawnOwnedProcess without immediately tracking child and detached via trackChild",
      "src/daemon/provider-manager/ns-computed-value-alias.ts:1 passes or aliases spawnOwnedProcess as a value instead of calling and tracking it directly",
      "src/daemon/provider-manager/ns-destructure.ts:1 aliases, destructures, or dynamically indexes a module namespace exporting spawnOwnedProcess",
      "src/daemon/provider-manager/ns-dynamic-index.ts:1 aliases, destructures, or dynamically indexes a module namespace exporting spawnOwnedProcess",
      "src/daemon/provider-manager/ns-template-untracked.ts:1 calls spawnOwnedProcess without immediately tracking child and detached via trackChild",
      "src/daemon/provider-manager/ns-untracked.ts:1 calls spawnOwnedProcess without immediately tracking child and detached via trackChild",
      "src/daemon/provider-manager/reexport-spawn.ts re-exports spawnOwnedProcess outside src/daemon/platform/",
      "src/daemon/provider-manager/second-untracked.ts:1 calls spawnOwnedProcess without immediately tracking child and detached via trackChild",
      "src/daemon/provider-manager/spread-override.ts:1 calls spawnOwnedProcess without immediately tracking child and detached via trackChild",
      "src/daemon/provider-manager/untracked-probe.ts:1 calls spawnOwnedProcess without immediately tracking child and detached via trackChild",
      "src/daemon/provider-manager/value-alias.ts:1 passes or aliases spawnOwnedProcess as a value instead of calling and tracking it directly",
      "src/daemon/provider-manager/wrong-detached.ts:1 calls spawnOwnedProcess without immediately tracking child and detached via trackChild",
    ]);
  });

  it("keeps @larksuiteoapi/node-sdk confined to src/daemon/feishu/sdk.ts behind lazy dynamic imports", () => {
    expect(findFeishuSdkBoundaryViolations(repoSources())).toEqual([]);
  });

  it("does not load @larksuiteoapi/node-sdk or feishu/sdk.ts at runtime when starting a daemon without Feishu configured", { timeout: 25_000 }, async () => {
    const probeScript = [
      'import { createRequire, registerHooks } from "node:module";',
      'import { mkdtempSync, rmSync } from "node:fs";',
      'import { join } from "node:path";',
      'import { pathToFileURL } from "node:url";',
      'const seen = [];',
      'const isSdkSpec = (spec) => spec === "@larksuiteoapi/node-sdk" || spec.startsWith("@larksuiteoapi/node-sdk/");',
      'const isSdkUrl = (url) => {',
      '  const lower = url.toLowerCase();',
      '  return lower.includes("@larksuiteoapi/node-sdk") || lower.includes("@larksuiteoapi+node-sdk") || /\\/src\\/daemon\\/feishu\\/sdk(?:\\.[cm]?[jt]s)?(?:[?#]|$)/.test(lower);',
      '};',
      'registerHooks({',
      '  resolve(specifier, context, nextResolve) {',
      '    const res = nextResolve(specifier, context);',
      '    if (isSdkSpec(specifier) || isSdkUrl(res.url)) seen.push(`resolve:${specifier}->${res.url}`);',
      '    return res;',
      '  },',
      '  load(url, context, nextLoad) {',
      '    if (isSdkUrl(url)) seen.push(`load:${url}`);',
      '    return nextLoad(url, context);',
      '  },',
      '});',
      'const root = process.cwd();',
      'const { startDaemon } = await import(pathToFileURL(join(root, "src/daemon/daemon.ts")).href);',
      'const { shortOsTmpRoot } = await import(pathToFileURL(join(root, "src/daemon/session-tmp.ts")).href);',
      'const { ENV_HOME, ENV_PORT, VENDOR_LIST } = await import(pathToFileURL(join(root, "src/shared/index.ts")).href);',
      'const dir = mkdtempSync(join(shortOsTmpRoot(), "bw-sdk-"));',
      'try {',
      '  const env = { ...process.env, [ENV_HOME]: join(dir, "h"), [ENV_PORT]: "0" };',
      '  for (const { id, cli } of VENDOR_LIST) env[cli.envVar] = join(dir, `missing-${id}`);',
      '  const daemon = await startDaemon({ userHome: join(dir, "u"), env, log: () => {} });',
      '  await daemon.stop();',
      '} finally {',
      '  rmSync(dir, { recursive: true, force: true });',
      '}',
      'await new Promise((resolve) => setImmediate(resolve));',
      'const beforeExplicitLoad = [...seen];',
      'const req = createRequire(import.meta.url);',
      'const cjsCacheBefore = Object.keys(req.cache).filter((key) => key.toLowerCase().includes("larksuiteoapi"));',
      'await import(pathToFileURL(join(root, "src/daemon/feishu/sdk.ts")).href);',
      'const afterExplicitLoad = [...seen];',
      'process.stdout.write(`\\n__FEISHU_LAZY_PROBE__=${JSON.stringify({ beforeExplicitLoad, cjsCacheBefore, afterExplicitLoad })}\\n`);',
    ].join("\n");

    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const key of PARENT_SESSION_ENV) delete env[key];
    const { stdout } = await execFileAsync(process.execPath, ["--input-type=module", "-e", probeScript], {
      cwd: REPO_ROOT,
      env,
      timeout: 20_000,
    });
    const line = stdout.split("\n").find((entry) => entry.startsWith("__FEISHU_LAZY_PROBE__="));
    expect(line, `missing probe output in stdout:\n${stdout}`).toBeDefined();
    const result = JSON.parse(line!.slice("__FEISHU_LAZY_PROBE__=".length)) as {
      beforeExplicitLoad: string[];
      cjsCacheBefore: string[];
      afterExplicitLoad: string[];
    };
    expect(result.beforeExplicitLoad).toEqual([]);
    expect(result.cjsCacheBefore).toEqual([]);
    expect(result.afterExplicitLoad.some((entry) => entry.toLowerCase().includes("feishu/sdk"))).toBe(true);
    expect(result.afterExplicitLoad.some((entry) => entry.toLowerCase().includes("larksuiteoapi"))).toBe(true);
  });

  it("flags direct/subpath Feishu SDK imports, bare require, static sdk.ts imports, non-context dynamic sdk.ts imports, and eager top-level dynamic imports while allowing lazy context adapters", () => {
    const sample = new Map<string, string>([
      ["src/daemon/feishu/sdk.ts", 'import * as lark from "@larksuiteoapi/node-sdk"; export const ok = lark;'],
      ["src/daemon/feishu/context.ts", 'import type { registerFeishuApp } from "./sdk.ts"; export const load = async () => (await import("./sdk.ts")).createFeishuSdkTransport;'],
      ["src/daemon/feishu/bad-pkg.ts", 'import * as lark from "@larksuiteoapi/node-sdk"; export const x = lark;'],
      ["src/daemon/feishu/bad-subpath-import.ts", 'import * as lark from "@larksuiteoapi/node-sdk/lib/index.js"; export const x = lark;'],
      ["src/daemon/feishu/bad-subpath-reexport.ts", 'export { Client } from "@larksuiteoapi/node-sdk/lib/index.js";'],
      ["src/daemon/feishu/bad-subpath-dyn.ts", 'export const load = () => import("@larksuiteoapi/node-sdk/lib/index.js");'],
      ["src/daemon/feishu/bad-named-default-pkg.ts", 'import { default as lark } from "@larksuiteoapi/node-sdk"; export const x = lark;'],
      ["src/daemon/feishu/bad-split-dyn.ts", 'export const load = () => import("@larksuiteoapi/" + "node-" + "sdk");'],
      ["src/daemon/feishu/bad-bare-require.ts", 'export const load = () => require("@larksuiteoapi/node-sdk");'],
      ["src/daemon/feishu/bad-static.ts", 'import { createFeishuSdkTransport } from "./sdk.ts"; export const x = createFeishuSdkTransport;'],
      ["src/daemon/feishu/bad-reexport.ts", 'export { createFeishuSdkTransport } from "./sdk.ts";'],
      ["src/daemon/feishu/bad-top-level-dyn.ts", 'void import("./sdk.ts"); export const x = 1;'],
      ["src/daemon/feishu/bad-top-level-iife.ts", 'void (async () => { await import("./sdk.js"); })(); export const x = 1;'],
      ["src/daemon/feishu/bad-top-level-iife-instantiated.ts", 'void (((async () => { await import("./sdk.js"); }) as <T>() => Promise<void>)<void>)(); export const x = 1;'],
      ["src/daemon/feishu/bad-lazy-other.ts", 'export const load = () => import("./sdk.ts");'],
      ["src/daemon/feishu/bad-lazy-split.ts", 'export const load = () => import(("./sd" + "k.ts") as string);'],
      ["src/daemon/feishu/bad-lazy-template.ts", "export const load = () => import(`./sdk.js`);"],
      ["src/daemon/bad-other-dir-lazy.ts", 'export const load = () => import("./feishu/sdk.ts");'],
      ["src/daemon/daemon.ts", 'import { registerFeishuApp } from "./feishu/sdk.ts"; export const x = registerFeishuApp;'],
      ["src/daemon/bad-daemon-top-dyn.ts", 'export const sdkPromise = import("./feishu/sdk.ts");'],
    ]);
    expect(findFeishuSdkBoundaryViolations(sample)).toEqual([
      "src/daemon/bad-daemon-top-dyn.ts eagerly imports src/daemon/feishu/sdk.ts at module top level; keep dynamic import() inside a lazy adapter function",
      "src/daemon/bad-other-dir-lazy.ts dynamically imports src/daemon/feishu/sdk.ts outside src/daemon/feishu/context.ts; route Feishu operations through transport.ts",
      "src/daemon/daemon.ts statically imports src/daemon/feishu/sdk.ts; use dynamic import() so daemons without Feishu skip loading the SDK",
      "src/daemon/feishu/bad-bare-require.ts requires @larksuiteoapi/node-sdk outside src/daemon/feishu/sdk.ts",
      "src/daemon/feishu/bad-lazy-other.ts dynamically imports src/daemon/feishu/sdk.ts outside src/daemon/feishu/context.ts; route Feishu operations through transport.ts",
      "src/daemon/feishu/bad-lazy-split.ts dynamically imports src/daemon/feishu/sdk.ts outside src/daemon/feishu/context.ts; route Feishu operations through transport.ts",
      "src/daemon/feishu/bad-lazy-template.ts dynamically imports src/daemon/feishu/sdk.ts outside src/daemon/feishu/context.ts; route Feishu operations through transport.ts",
      "src/daemon/feishu/bad-named-default-pkg.ts imports @larksuiteoapi/node-sdk outside src/daemon/feishu/sdk.ts",
      "src/daemon/feishu/bad-pkg.ts imports @larksuiteoapi/node-sdk outside src/daemon/feishu/sdk.ts",
      "src/daemon/feishu/bad-reexport.ts statically re-exports src/daemon/feishu/sdk.ts",
      "src/daemon/feishu/bad-split-dyn.ts dynamically imports @larksuiteoapi/node-sdk outside src/daemon/feishu/sdk.ts",
      "src/daemon/feishu/bad-static.ts statically imports src/daemon/feishu/sdk.ts; use dynamic import() so daemons without Feishu skip loading the SDK",
      "src/daemon/feishu/bad-subpath-dyn.ts dynamically imports @larksuiteoapi/node-sdk/lib/index.js outside src/daemon/feishu/sdk.ts",
      "src/daemon/feishu/bad-subpath-import.ts imports @larksuiteoapi/node-sdk/lib/index.js outside src/daemon/feishu/sdk.ts",
      "src/daemon/feishu/bad-subpath-reexport.ts re-exports @larksuiteoapi/node-sdk/lib/index.js outside src/daemon/feishu/sdk.ts",
      "src/daemon/feishu/bad-top-level-dyn.ts eagerly imports src/daemon/feishu/sdk.ts at module top level; keep dynamic import() inside a lazy adapter function",
      "src/daemon/feishu/bad-top-level-iife-instantiated.ts eagerly imports src/daemon/feishu/sdk.ts at module top level; keep dynamic import() inside a lazy adapter function",
      "src/daemon/feishu/bad-top-level-iife.ts eagerly imports src/daemon/feishu/sdk.ts at module top level; keep dynamic import() inside a lazy adapter function",
    ]);
    expect(
      findFeishuSdkBoundaryViolations(new Map([["src/daemon/feishu/context.ts", 'export const p = import("./sdk.ts");']])),
    ).toEqual([
      "src/daemon/feishu/context.ts eagerly imports src/daemon/feishu/sdk.ts at module top level; keep dynamic import() inside a lazy adapter function",
    ]);
  });

  it("keeps database transactions synchronous and free of ledger/store network or process imports and direct sync I/O", () => {
    expect(findTransactionSafetyViolations(repoSources())).toEqual([]);
  });

  it("flags ledger/store network/process imports, fetch calls, async transactions, and direct sync I/O outside p.after.push across alias and wrapper variants", () => {
    const sample = new Map<string, string>([
      [
        "src/daemon/ledger/ok.ts",
        [
          'import type { ChildProcess } from "node:child_process";',
          'import { existsSync, mkdirSync, rmSync } from "node:fs";',
          "export type P = ChildProcess;",
          "export function run(write: (fn: (p: { after: (() => void)[] }) => void) => void, dir: string) {",
          "  write((p) => {",
          "    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });",
          "    p.after.push(() => { rmSync(dir, { recursive: true, force: true }); });",
          "  });",
          "}",
        ].join("\n"),
      ],
      ["src/daemon/ledger/bad-cp.ts", 'import { execFileSync } from "node:child_process"; export const run = () => execFileSync("git", ["status"]);'],
      ["src/daemon/store/bad-http.ts", 'import { request } from "node:https"; export const r = request;'],
      ["src/daemon/ledger/bad-ws.ts", 'export const load = () => import("ws/lib/websocket.js");'],
      ["src/daemon/store/bad-net-reexport.ts", 'export * from "net";'],
      [
        "src/daemon/ledger/bad-fetch.ts",
        [
          "export async function f() {",
          '  await fetch("https://example.com");',
          '  await globalThis["fe" + "tch"]("https://example.com");',
          '  const { fetch: doFetch } = globalThis;',
          '  await ((doFetch as <T>() => Promise<T>)<void>)();',
          "  let assigned;",
          "  assigned = fetch;",
          '  await assigned("https://example.com");',
          "}",
          "export function withDefault(fn = fetch, g = globalThis) {",
          '  fn("https://example.com");',
          '  g.fetch("https://example.com");',
          "}",
          "export function withDestructuredDefault({ fetch: fn } = globalThis) {",
          '  return fn("https://example.com");',
          "}",
        ].join("\n"),
      ],
      ["src/daemon/ledger/ok-shadowed-fetch.ts", 'export function f(fetch: (url: string) => void) { fetch("https://example.com"); }'],
      ["src/daemon/store/bad-async-tx.ts", "export function f(db: { transaction: (fn: () => unknown) => unknown }) { return db.transaction(async () => 1); }"],
      ["src/daemon/ledger/bad-async-write.ts", "const work = async () => 1; export function f(ctx: { write: (fn: () => unknown) => unknown }) { return ctx?.write(work); }"],
      [
        "src/daemon/ledger/bad-io-direct.ts",
        [
          'import { writeFileSync as save, copyFileSync, unlinkSync } from "node:fs";',
          'import * as fsNs from "node:fs";',
          "export function f(write: (fn: (p: { after: (() => void)[] }) => void) => void) {",
          '  write((p) => {',
          '    save("/tmp/a", "x");',
          '    ((copyFileSync as <T>(a: string, b: string) => T)<void>)("/tmp/a", "/tmp/b");',
          '    fsNs["rm" + "Sync"]("/tmp/a");',
          '    const { unlinkSync: del } = fsNs;',
          '    del("/tmp/b");',
          '    p.after.push(unlinkSync("/tmp/c") as unknown as () => void);',
          '    const d = fsNs.default;',
          '    d.writeFileSync("/tmp/d", "x");',
          '    const defRm = fsNs.default.rmSync;',
          '    defRm("/tmp/e");',
          '    const { default: { unlinkSync: defDel } } = fsNs;',
          '    defDel("/tmp/f");',
          "  });",
          '  write((_p, x = save("/tmp/g", "x")) => x);',
          '  write((_p, { y = unlinkSync("/tmp/h") } = {}) => y);',
          "}",
        ].join("\n"),
      ],
      [
        "src/daemon/resources/bad-tx-exec.ts",
        [
          'import * as cp from "node:child_process";',
          "export function f(db: { transaction: (fn: () => void) => void }) {",
          '  db["transaction"](() => { cp?.spawnSync("git", ["status"]); });',
          "}",
        ].join("\n"),
      ],
    ]);
    expect(findTransactionSafetyViolations(sample)).toEqual([
      "src/daemon/ledger/bad-async-write.ts:1 passes an async callback to write(); database transactions must stay synchronous",
      "src/daemon/ledger/bad-cp.ts imports node:child_process inside daemon ledger/store",
      "src/daemon/ledger/bad-fetch.ts:11 calls fetch() inside daemon ledger/store",
      "src/daemon/ledger/bad-fetch.ts:12 calls fetch() inside daemon ledger/store",
      "src/daemon/ledger/bad-fetch.ts:15 calls fetch() inside daemon ledger/store",
      "src/daemon/ledger/bad-fetch.ts:2 calls fetch() inside daemon ledger/store",
      "src/daemon/ledger/bad-fetch.ts:3 calls fetch() inside daemon ledger/store",
      "src/daemon/ledger/bad-fetch.ts:5 calls fetch() inside daemon ledger/store",
      "src/daemon/ledger/bad-fetch.ts:8 calls fetch() inside daemon ledger/store",
      "src/daemon/ledger/bad-io-direct.ts:10 calls unlinkSync() inside write() outside p.after.push(...)",
      "src/daemon/ledger/bad-io-direct.ts:12 calls writeFileSync() inside write() outside p.after.push(...)",
      "src/daemon/ledger/bad-io-direct.ts:14 calls rmSync() inside write() outside p.after.push(...)",
      "src/daemon/ledger/bad-io-direct.ts:16 calls unlinkSync() inside write() outside p.after.push(...)",
      "src/daemon/ledger/bad-io-direct.ts:18 calls writeFileSync() inside write() outside p.after.push(...)",
      "src/daemon/ledger/bad-io-direct.ts:19 calls unlinkSync() inside write() outside p.after.push(...)",
      "src/daemon/ledger/bad-io-direct.ts:5 calls writeFileSync() inside write() outside p.after.push(...)",
      "src/daemon/ledger/bad-io-direct.ts:6 calls copyFileSync() inside write() outside p.after.push(...)",
      "src/daemon/ledger/bad-io-direct.ts:7 calls rmSync() inside write() outside p.after.push(...)",
      "src/daemon/ledger/bad-io-direct.ts:9 calls unlinkSync() inside write() outside p.after.push(...)",
      "src/daemon/ledger/bad-ws.ts dynamically imports ws/lib/websocket.js inside daemon ledger/store",
      "src/daemon/resources/bad-tx-exec.ts:3 calls spawnSync() inside .transaction() outside p.after.push(...)",
      "src/daemon/store/bad-async-tx.ts:1 passes an async callback to .transaction(); database transactions must stay synchronous",
      "src/daemon/store/bad-http.ts imports node:https inside daemon ledger/store",
      "src/daemon/store/bad-net-reexport.ts re-exports net inside daemon ledger/store",
    ]);
  });

  it("pairs every production AbortSignal abort listener with removeEventListener in the same scope", () => {
    expect(findUnpairedAbortListeners(repoSources())).toEqual([]);
  });

  it("flags inline/once-only/bound abort listeners and unpaired named listeners across wrapper, computed, and class scopes", () => {
    const sample = new Map<string, string>([
      [
        "src/daemon/ok-paired.ts",
        [
          "export async function wait(signal: AbortSignal, work: Promise<void>) {",
          "  const onAbort = () => {};",
          '  signal?.addEventListener("abort", onAbort, { once: true });',
          '  try { await work; } finally { signal?.removeEventListener("abort", onAbort); }',
          "}",
          "export class Runner {",
          "  #signal: AbortSignal;",
          "  #onAbort = () => {};",
          "  constructor(s: AbortSignal) { this.#signal = s; }",
          '  start() { this.#signal.addEventListener("abort", this.#onAbort, { once: true }); }',
          '  stop() { this.#signal.removeEventListener("abort", this.#onAbort); }',
          "}",
          "export async function outerDeclared(signal: AbortSignal) {",
          "  let onAbort: (() => void) | undefined;",
          "  try {",
          "    await new Promise<void>((resolve) => {",
          "      onAbort = () => resolve();",
          '      signal.addEventListener("abort", onAbort, { once: true });',
          "    });",
          '  } finally { if (onAbort) signal.removeEventListener("abort", onAbort); }',
          "}",
          "export async function outerFunctionDecl(signal: AbortSignal) {",
          "  let done = () => {};",
          "  function onAbort() { done(); }",
          "  try {",
          "    await new Promise<void>((resolve) => {",
          "      done = resolve;",
          '      signal.addEventListener("abort", onAbort, { once: true });',
          "    });",
          '  } finally { signal.removeEventListener("abort", onAbort); }',
          "}",
          "export function pairedCallAndApply(signal: AbortSignal) {",
          "  const onAbort = () => {};",
          '  signal.addEventListener.apply(signal, ["abort", onAbort]);',
          '  signal.removeEventListener.apply(signal, ["abort", onAbort]);',
          "}",
        ].join("\n"),
      ],
      [
        "src/daemon/bad-inline-once.ts",
        'export function f(signal: AbortSignal) { signal.addEventListener("abort", () => {}, { once: true }); }',
      ],
      [
        "src/daemon/bad-inline-wrapped.ts",
        'export function f(signal: AbortSignal) { ((signal?.["add" + "Event" + "Listener"] as <T>(...a: unknown[]) => T)<void>)(("ab" + "ort") as const, (function () {}) as EventListener); }',
      ],
      [
        "src/daemon/bad-apply.ts",
        [
          "export function f(signal: AbortSignal) {",
          "  const onAbort = () => {};",
          '  signal.addEventListener.apply(signal, ["abort", onAbort]);',
          '  signal.addEventListener["apply"](signal, ["abort", () => {}] as const);',
          '  Reflect.apply(signal.addEventListener, signal, ["abort", () => {}]);',
          '  signal.addEventListener.call(signal, "abort", onAbort);',
          '  signal.addEventListener.bind(signal)("abort", () => {});',
          "}",
        ].join("\n"),
      ],
      [
        "src/daemon/bad-bind.ts",
        'export function f(signal: AbortSignal, fn: () => void) { signal.addEventListener("abort", fn.bind(null), { once: true }); }',
      ],
      [
        "src/daemon/bad-unpaired-named.ts",
        'export function f(signal: AbortSignal) { const onAbort = () => {}; signal.addEventListener("abort", onAbort, { once: true }); }',
      ],
      [
        "src/daemon/bad-wrong-scope.ts",
        [
          "const shared = () => {};",
          'export function a(signal: AbortSignal) { signal.addEventListener("abort", shared); }',
          'export function b(signal: AbortSignal) { signal.removeEventListener("abort", shared); }',
        ].join("\n"),
      ],
      [
        "src/daemon/bad-class-unpaired.ts",
        [
          "export class Leaky {",
          "  #signal: AbortSignal;",
          "  #onAbort = () => {};",
          "  constructor(s: AbortSignal) { this.#signal = s; }",
          '  start() { this.#signal.addEventListener("abort", this.#onAbort, { once: true }); }',
          "}",
        ].join("\n"),
      ],
    ]);
    expect(findUnpairedAbortListeners(sample)).toEqual([
      'src/daemon/bad-apply.ts:3 attaches addEventListener("abort", onAbort) without a matching removeEventListener("abort", onAbort) in the same scope',
      'src/daemon/bad-apply.ts:4 passes an inline/non-removable handler to addEventListener("abort", ...); bind a named listener and pair with removeEventListener',
      'src/daemon/bad-apply.ts:5 passes an inline/non-removable handler to addEventListener("abort", ...); bind a named listener and pair with removeEventListener',
      'src/daemon/bad-apply.ts:6 attaches addEventListener("abort", onAbort) without a matching removeEventListener("abort", onAbort) in the same scope',
      'src/daemon/bad-apply.ts:7 passes an inline/non-removable handler to addEventListener("abort", ...); bind a named listener and pair with removeEventListener',
      'src/daemon/bad-bind.ts:1 passes an inline/non-removable handler to addEventListener("abort", ...); bind a named listener and pair with removeEventListener',
      'src/daemon/bad-class-unpaired.ts:5 attaches addEventListener("abort", this.#onAbort) without a matching removeEventListener("abort", this.#onAbort) in the same scope',
      'src/daemon/bad-inline-once.ts:1 passes an inline/non-removable handler to addEventListener("abort", ...); bind a named listener and pair with removeEventListener',
      'src/daemon/bad-inline-wrapped.ts:1 passes an inline/non-removable handler to addEventListener("abort", ...); bind a named listener and pair with removeEventListener',
      'src/daemon/bad-unpaired-named.ts:1 attaches addEventListener("abort", onAbort) without a matching removeEventListener("abort", onAbort) in the same scope',
      'src/daemon/bad-wrong-scope.ts:2 attaches addEventListener("abort", shared) without a matching removeEventListener("abort", shared) in the same scope',
    ]);
  });

  it("never gates lstatSync() behind existsSync() on the same path in production code", () => {
    expect(findExistsSyncGatedLstatSync(repoSources())).toEqual([]);
  });

  it("flags existsSync-gated lstatSync across if, early-return, &&, ternary, alias, namespace, and wrapper variants while allowing safe orderings", () => {
    const sample = new Map<string, string>([
      [
        "src/daemon/ok-order.ts",
        [
          'import { existsSync, lstatSync, mkdirSync, realpathSync } from "node:fs";',
          "export function ok(p: string, other: string) {",
          "  if (lstatSync(p).isSymbolicLink()) {",
          "    const target = existsSync(p) ? realpathSync(p) : p;",
          "    return target;",
          "  }",
          "  if (existsSync(other)) return lstatSync(p).isDirectory();",
          "  if (!existsSync(p)) mkdirSync(p);",
          "  return lstatSync(p).isDirectory();",
          "}",
          "export function checkDangling(p: string) {",
          "  const missing = !existsSync(p);",
          "  if (missing) return lstatSync(p).isSymbolicLink();",
          "  return false;",
          "}",
          "export function checkDanglingEq(p: string) {",
          "  if (existsSync(p) === false) return lstatSync(p).isSymbolicLink();",
          "  return false;",
          "}",
        ].join("\n"),
      ],
      [
        "src/daemon/bad-if.ts",
        'import { existsSync, lstatSync } from "node:fs"; export function f(p: string) { if (existsSync(p)) return lstatSync(p).isSymbolicLink(); return false; }',
      ],
      [
        "src/daemon/bad-and.ts",
        'import { existsSync as has, lstatSync as ls } from "node:fs"; export const f = (p: string) => has(p) && ((ls as <T>(x: string) => T)<{ isSymbolicLink(): boolean }>)(p).isSymbolicLink();',
      ],
      [
        "src/daemon/bad-ternary.ts",
        'import * as fs from "node:fs"; export const f = (p: string) => fs["exists" + "Sync"](p) ? fs?.["lstat" + "Sync"](p).isSymbolicLink() : false;',
      ],
      [
        "src/daemon/bad-early-return.ts",
        [
          'import * as fs from "node:fs";',
          "export function f(p: string) {",
          "  const { existsSync: check, lstatSync: statL } = fs;",
          "  if (!check(p)) return false;",
          "  return statL(p).isSymbolicLink();",
          "}",
        ].join("\n"),
      ],
      [
        "src/daemon/bad-bool-local.ts",
        [
          'import { existsSync, lstatSync } from "node:fs";',
          "export function f(p: string) {",
          "  const ok = existsSync(p);",
          "  if (ok) return lstatSync(p).isSymbolicLink();",
          "  return false;",
          "}",
        ].join("\n"),
      ],
      [
        "src/daemon/bad-neg-local.ts",
        [
          'import { existsSync, lstatSync } from "node:fs";',
          "export function a(p: string) {",
          "  const missing = !existsSync(p);",
          "  if (missing) return false;",
          "  return lstatSync(p).isSymbolicLink();",
          "}",
          "export function b(p: string) {",
          "  const missing = !existsSync(p);",
          "  if (!missing) return lstatSync(p).isSymbolicLink();",
          "  return false;",
          "}",
          "export function c(p: string) {",
          "  const absent = existsSync(p) === false;",
          "  return absent ? false : lstatSync(p).isSymbolicLink();",
          "}",
        ].join("\n"),
      ],
      [
        "src/daemon/bad-comparisons.ts",
        [
          'import { existsSync, lstatSync } from "node:fs";',
          "export function f1(p: string) { if (existsSync(p) === true) return lstatSync(p).isSymbolicLink(); return false; }",
          "export function f2(p: string) { if (existsSync(p) !== false) return lstatSync(p).isSymbolicLink(); return false; }",
          "export function f3(p: string) { if (existsSync(p) === false) return false; return lstatSync(p).isSymbolicLink(); }",
          "export function f4(p: string) { if (true !== existsSync(p)) return false; return lstatSync(p).isSymbolicLink(); }",
        ].join("\n"),
      ],
      [
        "src/daemon/bad-ns-default.ts",
        [
          'import * as fs from "node:fs";',
          "export function f(p: string) {",
          "  const ex = fs.default.existsSync;",
          "  const { default: { lstatSync: ls } } = fs;",
          "  if (ex(p)) return ls(p).isSymbolicLink();",
          "  return false;",
          "}",
        ].join("\n"),
      ],
      [
        "src/daemon/bad-else.ts",
        'import { existsSync, lstatSync } from "node:fs"; export function f(p: string) { if (!existsSync(p)) return false; else return lstatSync(p).isSymbolicLink(); }',
      ],
    ]);
    expect(findExistsSyncGatedLstatSync(sample)).toEqual([
      "src/daemon/bad-and.ts:1 gates lstatSync() behind existsSync() on the same path, letting dangling symlinks bypass symlink checks",
      "src/daemon/bad-bool-local.ts:4 gates lstatSync() behind existsSync() on the same path, letting dangling symlinks bypass symlink checks",
      "src/daemon/bad-comparisons.ts:2 gates lstatSync() behind existsSync() on the same path, letting dangling symlinks bypass symlink checks",
      "src/daemon/bad-comparisons.ts:3 gates lstatSync() behind existsSync() on the same path, letting dangling symlinks bypass symlink checks",
      "src/daemon/bad-comparisons.ts:4 gates lstatSync() behind existsSync() on the same path, letting dangling symlinks bypass symlink checks",
      "src/daemon/bad-comparisons.ts:5 gates lstatSync() behind existsSync() on the same path, letting dangling symlinks bypass symlink checks",
      "src/daemon/bad-else.ts:1 gates lstatSync() behind existsSync() on the same path, letting dangling symlinks bypass symlink checks",
      "src/daemon/bad-if.ts:1 gates lstatSync() behind existsSync() on the same path, letting dangling symlinks bypass symlink checks",
      "src/daemon/bad-early-return.ts:5 gates lstatSync() behind existsSync() on the same path, letting dangling symlinks bypass symlink checks",
      "src/daemon/bad-neg-local.ts:14 gates lstatSync() behind existsSync() on the same path, letting dangling symlinks bypass symlink checks",
      "src/daemon/bad-neg-local.ts:5 gates lstatSync() behind existsSync() on the same path, letting dangling symlinks bypass symlink checks",
      "src/daemon/bad-neg-local.ts:9 gates lstatSync() behind existsSync() on the same path, letting dangling symlinks bypass symlink checks",
      "src/daemon/bad-ns-default.ts:5 gates lstatSync() behind existsSync() on the same path, letting dangling symlinks bypass symlink checks",
      "src/daemon/bad-ternary.ts:1 gates lstatSync() behind existsSync() on the same path, letting dangling symlinks bypass symlink checks",
    ].sort());
  });

  it("finds registered entries by kind and target via findResourceEntry", () => {
    const msgEntry = findResourceEntry("sqlite_table", "messages");
    expect(msgEntry).toMatchObject({ id: "table:messages", kind: "sqlite_table", target: "messages", growth: "growing" });
    expect(findResourceEntry("sqlite_table", "nonexistent_table")).toBeNull();
    expect(findResourceEntry("data_dir", "messages")).toBeNull();
  });
});
