import { execFile } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { promisify } from "node:util";
import { parseSync } from "oxc-parser";
import { describe, expect, it } from "vitest";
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
const WRAPPERS = new Set([
  "ParenthesizedExpression",
  "TSAsExpression",
  "TSNonNullExpression",
  "TSSatisfiesExpression",
  "TSTypeAssertion",
  "ChainExpression",
]);
const FUNC_TYPES = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"]);

type AstNode = { type: string; [key: string]: unknown };
const isAstNode = (v: unknown): v is AstNode => typeof v === "object" && v !== null && typeof (v as AstNode).type === "string";

function unwrap(node: unknown): AstNode | undefined {
  let current = isAstNode(node) ? node : undefined;
  while (current && WRAPPERS.has(current.type)) current = current.expression as AstNode | undefined;
  return current;
}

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
const ASYNC_CHILD_PROCESS_EXPORTS = new Set(["spawn", "execFile", "exec", "fork"]);
const CHILD_PROCESS_SPECIFIERS = new Set(["node:child_process", "child_process"]);
const NODE_MODULE_SPECIFIERS = new Set(["node:module", "module"]);
const NODE_PROCESS_SPECIFIERS = new Set(["node:process", "process"]);
const SPAWN_OWNED_MODULES = new Set(["src/daemon/platform/index.ts", "src/daemon/platform/win32/process-tree.ts"]);
const PROCESS_LEDGER_MODULE = "src/daemon/process-ledger.ts";
const FEISHU_SDK_FILE = "src/daemon/feishu/sdk.ts";
const FEISHU_SDK_PKG = "@larksuiteoapi/node-sdk";
const DYNAMIC_MODULE_LOAD_PREFILTER = /\b(?:createRequire|getBuiltinModule|require)\b|\bimport\s*\(|["'](?:node:)?(?:module|process)["']|\bprocess\s*\[/u;

function resolveRelativeModule(file: string, spec: string | undefined): string | null {
  if (!spec || (!spec.startsWith("./") && !spec.startsWith("../"))) return null;
  const clean = spec.split(/[?#]/, 1)[0]!;
  return relative(REPO_ROOT, join(REPO_ROOT, dirname(file), clean)).split(sep).join("/");
}

function staticStringValue(node: unknown, constStrings?: ReadonlyMap<string, string>): string | undefined {
  const expr = unwrap(node);
  if (!expr) return undefined;
  if (expr.type === "Literal" && typeof expr.value === "string") return expr.value;
  if (expr.type === "TemplateLiteral") {
    const expressions = (expr.expressions as unknown[] | undefined) ?? [];
    const quasis = (expr.quasis as AstNode[] | undefined) ?? [];
    let out = "";
    for (let i = 0; i < quasis.length; i++) {
      const val = quasis[i]?.value as { cooked?: string | null; raw?: string } | undefined;
      const chunk = val?.cooked ?? val?.raw;
      if (chunk === undefined) return undefined;
      out += chunk;
      if (i < expressions.length) {
        const part = staticStringValue(expressions[i], constStrings);
        if (part === undefined) return undefined;
        out += part;
      }
    }
    return out;
  }
  if (expr.type === "Identifier") return constStrings?.get(expr.name as string);
  if (expr.type === "BinaryExpression" && expr.operator === "+") {
    const left = staticStringValue(expr.left, constStrings);
    const right = staticStringValue(expr.right, constStrings);
    return left !== undefined && right !== undefined ? left + right : undefined;
  }
  return undefined;
}

function memberPropertyName(member: AstNode, constStrings?: ReadonlyMap<string, string>): string | undefined {
  if (member.computed) return staticStringValue(member.property, constStrings);
  const prop = member.property as AstNode | undefined;
  return prop?.type === "Identifier" ? (prop.name as string) : undefined;
}

function objectPropertyKeyName(prop: AstNode, constStrings?: ReadonlyMap<string, string>): string | undefined {
  if (prop.computed) return staticStringValue(prop.key, constStrings);
  const key = prop.key as AstNode | undefined;
  if (!key) return undefined;
  if (key.type === "Identifier") return key.name as string;
  if (key.type === "Literal" && typeof key.value === "string") return key.value;
  return undefined;
}

function collectConstStrings(program: AstNode): Map<string, string> {
  const constInits = new Map<string, AstNode[]>();
  const invalidated = new Set<string>();
  const invalidate = (name: string) => invalidated.add(name);
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(visit);
    if (!isAstNode(node)) return;
    if (node.type === "VariableDeclaration") {
      const isConst = node.kind === "const";
      for (const decl of (node.declarations as AstNode[] | undefined) ?? []) {
        if (isConst && isAstNode(decl.id) && decl.id.type === "Identifier" && isAstNode(decl.init)) {
          const name = decl.id.name as string;
          const list = constInits.get(name) ?? [];
          list.push(decl.init);
          constInits.set(name, list);
        } else {
          const names = new Set<string>();
          collectPatternNames(decl.id, names);
          for (const name of names) invalidate(name);
        }
      }
    } else if (node.type === "AssignmentExpression") {
      const names = new Set<string>();
      collectPatternNames(node.left, names);
      for (const name of names) invalidate(name);
    } else if (FUNC_TYPES.has(node.type)) {
      const names = new Set<string>();
      for (const param of (node.params as unknown[] | undefined) ?? []) collectPatternNames(param, names);
      for (const name of names) invalidate(name);
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === "type" || key === "start" || key === "end") continue;
      visit(value);
    }
  };
  visit(program);
  const out = new Map<string, string>();
  for (let pass = 0; pass < 4; pass++) {
    let changed = false;
    for (const [name, inits] of constInits) {
      if (invalidated.has(name) || out.has(name)) continue;
      const values = inits.map((init) => staticStringValue(init, out));
      if (values.every((val) => val !== undefined && val === values[0])) {
        out.set(name, values[0]!);
        changed = true;
      }
    }
    if (!changed) break;
  }
  return out;
}

interface DynamicModuleLoads {
  imports: { spec: string; topLevel: boolean }[];
  requires: string[];
  builtins: string[];
}

function collectDynamicModuleLoads(
  program: AstNode,
  constStrings: ReadonlyMap<string, string> = collectConstStrings(program),
): DynamicModuleLoads {
  const body = (program.body as AstNode[] | undefined) ?? [];
  const moduleNamespaces = new Set<string>();
  const createRequireFns = new Set<string>();
  const requireFns = new Set<string>();
  const processNamespaces = new Set<string>(["process"]);
  const getBuiltinFns = new Set<string>();

  for (const stmt of body) {
    if (stmt.type !== "ImportDeclaration" || stmt.importKind === "type") continue;
    const spec = (stmt.source as { value?: string } | undefined)?.value;
    if (!spec) continue;
    const isNodeMod = NODE_MODULE_SPECIFIERS.has(spec);
    const isNodeProc = NODE_PROCESS_SPECIFIERS.has(spec);
    if (!isNodeMod && !isNodeProc) continue;
    for (const item of (stmt.specifiers as AstNode[] | undefined) ?? []) {
      if ((item.type === "ImportNamespaceSpecifier" || item.type === "ImportDefaultSpecifier") && isAstNode(item.local)) {
        (isNodeMod ? moduleNamespaces : processNamespaces).add(item.local.name as string);
      } else if (item.type === "ImportSpecifier" && item.importKind !== "type" && isAstNode(item.imported) && isAstNode(item.local)) {
        const imported = (item.imported.name ?? item.imported.value) as string | undefined;
        if (imported === "default") (isNodeMod ? moduleNamespaces : processNamespaces).add(item.local.name as string);
        else if (isNodeMod && imported === "createRequire") createRequireFns.add(item.local.name as string);
        else if (isNodeProc && imported === "getBuiltinModule") getBuiltinFns.add(item.local.name as string);
      }
    }
  }

  const isProcessExpr = (node: unknown): boolean => {
    const expr = unwrap(node);
    if (!expr) return false;
    if (expr.type === "Identifier") return processNamespaces.has(expr.name as string);
    if (expr.type === "AwaitExpression") return isProcessExpr(expr.argument);
    if (expr.type === "MemberExpression") {
      const prop = memberPropertyName(expr, constStrings);
      if (prop === "default") return isProcessExpr(expr.object);
      if (prop === "process") return isIdent(expr.object, "globalThis") || isIdent(expr.object, "global");
    }
    if (expr.type === "ImportExpression") {
      const spec = staticStringValue(expr.source, constStrings);
      return spec !== undefined && NODE_PROCESS_SPECIFIERS.has(spec);
    }
    return false;
  };

  const isGetBuiltinModuleExpr = (node: unknown): boolean => {
    const expr = unwrap(node);
    if (!expr) return false;
    if (expr.type === "Identifier") return getBuiltinFns.has(expr.name as string);
    if (expr.type === "MemberExpression" && memberPropertyName(expr, constStrings) === "getBuiltinModule") {
      return isProcessExpr(expr.object);
    }
    return false;
  };

  const isRequireFnExpr = (node: unknown): boolean => {
    const expr = unwrap(node);
    if (!expr) return false;
    if (expr.type === "Identifier") return expr.name === "require" || requireFns.has(expr.name as string);
    if (expr.type === "MemberExpression" && memberPropertyName(expr, constStrings) === "require") {
      return isIdent(expr.object, "globalThis") || isIdent(expr.object, "global");
    }
    if (expr.type === "CallExpression") return isCreateRequireExpr(expr.callee);
    return false;
  };

  const isNodeModuleExpr = (node: unknown): boolean => {
    const expr = unwrap(node);
    if (!expr) return false;
    if (expr.type === "Identifier") return moduleNamespaces.has(expr.name as string);
    if (expr.type === "AwaitExpression") return isNodeModuleExpr(expr.argument);
    if (expr.type === "MemberExpression" && memberPropertyName(expr, constStrings) === "default") {
      return isNodeModuleExpr(expr.object);
    }
    if (expr.type === "ImportExpression") {
      const spec = staticStringValue(expr.source, constStrings);
      return spec !== undefined && NODE_MODULE_SPECIFIERS.has(spec);
    }
    if (expr.type === "CallExpression") {
      const first = staticStringValue((expr.arguments as unknown[] | undefined)?.[0], constStrings);
      if (first !== undefined && NODE_MODULE_SPECIFIERS.has(first)) {
        return isGetBuiltinModuleExpr(expr.callee) || isRequireFnExpr(expr.callee);
      }
    }
    return false;
  };

  const isCreateRequireExpr = (node: unknown): boolean => {
    const expr = unwrap(node);
    if (!expr) return false;
    if (expr.type === "Identifier") return createRequireFns.has(expr.name as string);
    if (expr.type === "MemberExpression" && memberPropertyName(expr, constStrings) === "createRequire") {
      return isNodeModuleExpr(expr.object);
    }
    return false;
  };

  const recordBinding = (target: unknown, rhs: unknown): boolean => {
    const lhs = isAstNode(target) ? target : undefined;
    if (!lhs || rhs === undefined) return false;
    let changed = false;
    if (lhs.type === "Identifier") {
      const name = lhs.name as string;
      if (isNodeModuleExpr(rhs) && !moduleNamespaces.has(name)) {
        moduleNamespaces.add(name);
        changed = true;
      }
      if (isCreateRequireExpr(rhs) && !createRequireFns.has(name)) {
        createRequireFns.add(name);
        changed = true;
      }
      if (isRequireFnExpr(rhs) && !requireFns.has(name)) {
        requireFns.add(name);
        changed = true;
      }
      if (isProcessExpr(rhs) && !processNamespaces.has(name)) {
        processNamespaces.add(name);
        changed = true;
      }
      if (isGetBuiltinModuleExpr(rhs) && !getBuiltinFns.has(name)) {
        getBuiltinFns.add(name);
        changed = true;
      }
    } else if (lhs.type === "ObjectPattern" && (isNodeModuleExpr(rhs) || isProcessExpr(rhs))) {
      const isModRhs = isNodeModuleExpr(rhs);
      const isProcRhs = isProcessExpr(rhs);
      for (const prop of (lhs.properties as AstNode[] | undefined) ?? []) {
        if (prop.type === "RestElement") {
          changed = recordBinding(prop.argument, rhs) || changed;
          continue;
        }
        if (prop.type !== "Property") continue;
        const key = objectPropertyKeyName(prop, constStrings);
        const val = isAstNode(prop.value) ? prop.value : undefined;
        const targetPattern = val?.type === "AssignmentPattern" ? (val.left as AstNode | undefined) : val;
        if (key === "default") {
          changed = recordBinding(targetPattern, rhs) || changed;
        } else if (isModRhs && key === "createRequire" && targetPattern?.type === "Identifier" && !createRequireFns.has(targetPattern.name as string)) {
          createRequireFns.add(targetPattern.name as string);
          changed = true;
        } else if (isProcRhs && key === "getBuiltinModule" && targetPattern?.type === "Identifier" && !getBuiltinFns.has(targetPattern.name as string)) {
          getBuiltinFns.add(targetPattern.name as string);
          changed = true;
        }
      }
    }
    return changed;
  };

  for (let pass = 0; pass < 4; pass++) {
    let changed = false;
    const scanBindings = (node: unknown): void => {
      if (Array.isArray(node)) return node.forEach(scanBindings);
      if (!isAstNode(node)) return;
      if (node.type === "VariableDeclarator") changed = recordBinding(node.id, node.init) || changed;
      else if (node.type === "AssignmentExpression" && node.operator === "=") changed = recordBinding(node.left, node.right) || changed;
      for (const [key, value] of Object.entries(node)) {
        if (key === "type" || key === "start" || key === "end") continue;
        scanBindings(value);
      }
    };
    scanBindings(program);
    if (!changed) break;
  }

  const imports: { spec: string; topLevel: boolean }[] = [];
  const requires: string[] = [];
  const builtins: string[] = [];

  const visit = (node: unknown, inLazyFunction: boolean, isCallee: boolean): void => {
    if (Array.isArray(node)) {
      for (const item of node) visit(item, inLazyFunction, false);
      return;
    }
    if (!isAstNode(node)) return;
    if (WRAPPERS.has(node.type)) {
      visit(node.expression, inLazyFunction, isCallee);
      return;
    }
    if (FUNC_TYPES.has(node.type)) {
      const nextLazy = isCallee ? inLazyFunction : true;
      visit(node.params, nextLazy, false);
      visit(node.body, nextLazy, false);
      return;
    }
    if (node.type === "ImportExpression") {
      const spec = staticStringValue(node.source, constStrings);
      if (spec !== undefined) imports.push({ spec, topLevel: !inLazyFunction });
    } else if (node.type === "CallExpression") {
      const first = staticStringValue((node.arguments as unknown[] | undefined)?.[0], constStrings);
      if (first !== undefined) {
        if (isRequireFnExpr(node.callee)) requires.push(first);
        else if (isGetBuiltinModuleExpr(node.callee)) builtins.push(first);
      }
      visit(node.callee, inLazyFunction, true);
      visit(node.arguments, inLazyFunction, false);
      return;
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === "type" || key === "start" || key === "end") continue;
      visit(value, inLazyFunction, false);
    }
  };
  visit(program, false, false);
  return { imports, requires, builtins };
}

function isChildProcessRuntimeImportOrReexport(stmt: AstNode): boolean {
  if (stmt.type === "ImportDeclaration" && stmt.importKind !== "type") {
    const spec = (stmt.source as { value?: string } | undefined)?.value;
    if (!spec || !CHILD_PROCESS_SPECIFIERS.has(spec)) return false;
    const specifiers = (stmt.specifiers as AstNode[] | undefined) ?? [];
    if (specifiers.length === 0) return false;
    return specifiers.some((item) => {
      if (item.type === "ImportNamespaceSpecifier" || item.type === "ImportDefaultSpecifier") return true;
      if (item.type !== "ImportSpecifier" || item.importKind === "type" || !isAstNode(item.imported)) return false;
      const imported = (item.imported.name ?? item.imported.value) as string | undefined;
      return imported === "default" || (imported !== undefined && ASYNC_CHILD_PROCESS_EXPORTS.has(imported));
    });
  }
  if (stmt.type === "ExportNamedDeclaration" && stmt.exportKind !== "type" && stmt.source) {
    const spec = (stmt.source as { value?: string } | undefined)?.value;
    if (!spec || !CHILD_PROCESS_SPECIFIERS.has(spec)) return false;
    const specifiers = (stmt.specifiers as AstNode[] | undefined) ?? [];
    return specifiers.some((item) => {
      if (item.exportKind === "type" || !isAstNode(item.local)) return false;
      const local = (item.local.name ?? item.local.value) as string | undefined;
      return local === "default" || (local !== undefined && ASYNC_CHILD_PROCESS_EXPORTS.has(local));
    });
  }
  if (stmt.type === "ExportAllDeclaration" && stmt.exportKind !== "type") {
    const spec = (stmt.source as { value?: string } | undefined)?.value;
    return spec !== undefined && CHILD_PROCESS_SPECIFIERS.has(spec);
  }
  return false;
}

function findRawAsyncChildProcessModules(sources: ReadonlyMap<string, string>): string[] {
  const hits: string[] = [];
  for (const [file, source] of sources) {
    if ((!file.startsWith("src/daemon/") && !file.startsWith("src/vendors/")) || file.includes("/fixtures/")) continue;
    if (!source.includes("child_process") && !DYNAMIC_MODULE_LOAD_PREFILTER.test(source)) continue;
    const { program, errors } = parseSync(file, source);
    if (errors.length > 0) throw new Error(`${file} does not parse: ${errors[0]!.message}`);
    const body = (program.body as unknown as AstNode[]) ?? [];
    const loads = collectDynamicModuleLoads(program as unknown as AstNode);
    const hasDynamic =
      loads.imports.some((entry) => CHILD_PROCESS_SPECIFIERS.has(entry.spec))
      || loads.requires.some((spec) => CHILD_PROCESS_SPECIFIERS.has(spec))
      || loads.builtins.some((spec) => CHILD_PROCESS_SPECIFIERS.has(spec));
    if (body.some(isChildProcessRuntimeImportOrReexport) || hasDynamic) {
      hits.push(file);
    }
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

function collectSpawnTrackingImports(
  file: string,
  body: readonly AstNode[],
  violations: string[],
): SpawnTrackingImports {
  const result: SpawnTrackingImports = {
    spawnOwnedFns: new Set(),
    spawnOwnedNamespaces: new Set(),
    trackChildFns: new Set(),
    trackChildNamespaces: new Set(),
  };
  for (const stmt of body) {
    if (stmt.type === "ImportDeclaration" && stmt.importKind !== "type") {
      const target = resolveRelativeModule(file, (stmt.source as { value?: string } | undefined)?.value);
      const specifiers = (stmt.specifiers as AstNode[] | undefined) ?? [];
      if (target !== null && SPAWN_OWNED_MODULES.has(target)) {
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
    } else if (stmt.type === "ExportNamedDeclaration" && stmt.exportKind !== "type" && stmt.source) {
      const target = resolveRelativeModule(file, (stmt.source as { value?: string } | undefined)?.value);
      const specifiers = (stmt.specifiers as AstNode[] | undefined) ?? [];
      if (
        target !== null
        && SPAWN_OWNED_MODULES.has(target)
        && specifiers.some((item) => {
          if (item.exportKind === "type" || !isAstNode(item.local)) return false;
          const local = (item.local.name ?? item.local.value) as string | undefined;
          return local === "spawnOwnedProcess" || local === "default";
        })
      ) {
        violations.push(`${file} re-exports spawnOwnedProcess outside src/daemon/platform/`);
      }
    } else if (stmt.type === "ExportAllDeclaration" && stmt.exportKind !== "type") {
      const target = resolveRelativeModule(file, (stmt.source as { value?: string } | undefined)?.value);
      if (target !== null && SPAWN_OWNED_MODULES.has(target)) {
        violations.push(`${file} re-exports spawnOwnedProcess outside src/daemon/platform/`);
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
  constStrings?: ReadonlyMap<string, string>,
): boolean {
  const expr = unwrap(node);
  if (expr?.type === "Identifier") return directNames.has(expr.name as string) && !shadowed.has(expr.name as string);
  if (expr?.type === "MemberExpression") {
    return isUnshadowedNamespace(expr.object, namespaces, shadowed) && memberPropertyName(expr, constStrings) === memberName;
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
  constStrings: ReadonlyMap<string, string>,
): boolean {
  if (stmt.type !== "ExpressionStatement") return false;
  const call = unwrap(stmt.expression);
  if (call?.type !== "CallExpression" || !isNamedOrMemberTarget(call.callee, imports.trackChildFns, imports.trackChildNamespaces, "trackChild", shadowed, constStrings)) {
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
  constStrings: ReadonlyMap<string, string>,
): { calls: AstNode[]; escapedRefs: AstNode[]; escapedNamespaces: AstNode[] } {
  const calls: AstNode[] = [];
  const escapedRefs: AstNode[] = [];
  const escapedNamespaces: AstNode[] = [];
  const visit = (node: unknown, shadowed: ReadonlySet<string>, isCallee: boolean): void => {
    if (Array.isArray(node)) {
      for (const item of node) visit(item, shadowed, false);
      return;
    }
    if (!isAstNode(node) || node.type === "ImportDeclaration" || node.type === "ExportAllDeclaration") return;
    if (node.type === "ExportNamedDeclaration" && node.source) return;
    if (node.type === "BreakStatement" || node.type === "ContinueStatement") return;
    if (node.type.startsWith("TS") && !WRAPPERS.has(node.type)) return;
    if (WRAPPERS.has(node.type)) return visit(node.expression, shadowed, isCallee);
    if (node.type === "LabeledStatement") return visit(node.body, shadowed, false);
    if (node.type === "ExportSpecifier") return visit(node.local, shadowed, false);
    if (FUNC_TYPES.has(node.type)) {
      const next = new Set(shadowed);
      for (const param of (node.params as unknown[] | undefined) ?? []) collectPatternNames(param, next);
      visit(node.params, next, false);
      visit(node.body, next, false);
      return;
    }
    if (node.type === "BlockStatement") {
      const next = new Set(shadowed);
      for (const name of collectShadowedNamesInBlock((node.body as AstNode[] | undefined) ?? [])) next.add(name);
      visit(node.body, next, false);
      return;
    }
    if (node.type === "CatchClause") {
      const next = new Set(shadowed);
      collectPatternNames(node.param, next);
      visit(node.body, next, false);
      return;
    }
    if (node.type === "ForStatement" || node.type === "ForInStatement" || node.type === "ForOfStatement") {
      const next = new Set(shadowed);
      const declNode = node.type === "ForStatement" ? node.init : node.left;
      if (isAstNode(declNode) && declNode.type === "VariableDeclaration") {
        for (const decl of (declNode.declarations as AstNode[] | undefined) ?? []) collectPatternNames(decl.id, next);
      }
      for (const [key, value] of Object.entries(node)) {
        if (key === "type" || key === "start" || key === "end") continue;
        visit(value, next, false);
      }
      return;
    }
    if (node.type === "CallExpression") {
      if (isNamedOrMemberTarget(node.callee, imports.spawnOwnedFns, imports.spawnOwnedNamespaces, "spawnOwnedProcess", shadowed, constStrings)) {
        calls.push(node);
      }
      visit(node.callee, shadowed, true);
      visit(node.arguments, shadowed, false);
      return;
    }
    if (node.type === "MemberExpression") {
      if (isUnshadowedNamespace(node.object, imports.spawnOwnedNamespaces, shadowed)) {
        const prop = memberPropertyName(node, constStrings);
        if (prop === undefined || prop === "default") escapedNamespaces.push(node);
        else if (prop === "spawnOwnedProcess" && !isCallee) escapedRefs.push(node);
        if (node.computed) visit(node.property, shadowed, false);
        return;
      }
      visit(node.object, shadowed, false);
      if (node.computed) visit(node.property, shadowed, false);
      return;
    }
    if (!isCallee && isNamedOrMemberTarget(node, imports.spawnOwnedFns, imports.spawnOwnedNamespaces, "spawnOwnedProcess", shadowed, constStrings)) {
      escapedRefs.push(node);
      return;
    }
    if (isUnshadowedNamespace(node, imports.spawnOwnedNamespaces, shadowed)) {
      escapedNamespaces.push(node);
      return;
    }
    if (node.type === "Property" || node.type === "MethodDefinition" || node.type === "PropertyDefinition") {
      if (node.computed) visit(node.key, shadowed, false);
      visit(node.value, shadowed, false);
      return;
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === "type" || key === "start" || key === "end") continue;
      visit(value, shadowed, false);
    }
  };
  visit(program, new Set(), false);
  return { calls, escapedRefs, escapedNamespaces };
}

function findUntrackedSpawnOwnedProcessCalls(sources: ReadonlyMap<string, string>): string[] {
  const violations: string[] = [];
  for (const [file, source] of sources) {
    if ((!file.startsWith("src/daemon/") && !file.startsWith("src/vendors/")) || file.includes("/fixtures/") || SPAWN_OWNED_MODULES.has(file)) continue;
    if (
      !source.includes("spawnOwnedProcess")
      && !source.includes("process-tree")
      && !source.includes("/platform")
      && !file.startsWith("src/daemon/platform/")
      && !DYNAMIC_MODULE_LOAD_PREFILTER.test(source)
    ) continue;
    const { program, errors } = parseSync(file, source);
    if (errors.length > 0) throw new Error(`${file} does not parse: ${errors[0]!.message}`);
    const astProgram = program as unknown as AstNode;
    const body = (astProgram.body as AstNode[] | undefined) ?? [];
    const imports = collectSpawnTrackingImports(file, body, violations);
    const constStrings = collectConstStrings(astProgram);

    const loads = collectDynamicModuleLoads(astProgram, constStrings);
    for (const spec of [...loads.imports.map((entry) => entry.spec), ...loads.requires]) {
      const target = resolveRelativeModule(file, spec);
      if (target !== null && SPAWN_OWNED_MODULES.has(target)) {
        violations.push(`${file} dynamically loads spawnOwnedProcess from ${target}`);
      }
    }

    if (imports.spawnOwnedFns.size === 0 && imports.spawnOwnedNamespaces.size === 0) continue;
    const { calls: allSpawnCalls, escapedRefs, escapedNamespaces } = collectSpawnOwnedUsages(astProgram, imports, constStrings);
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
      return expr?.type === "CallExpression" && isNamedOrMemberTarget(expr.callee, imports.spawnOwnedFns, imports.spawnOwnedNamespaces, "spawnOwnedProcess", shadowed, constStrings);
    };

    const analyzeNested = (node: unknown, shadowed: ReadonlySet<string>): void => {
      if (Array.isArray(node)) return node.forEach((item) => analyzeNested(item, shadowed));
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
      for (const [key, value] of Object.entries(node)) {
        if (key === "type" || key === "start" || key === "end") continue;
        analyzeNested(value, shadowed);
      }
    };

    const analyzeStatementList = (stmts: readonly AstNode[], shadowed: ReadonlySet<string>): SpawnObligation[] => {
      const active: SpawnObligation[] = [];
      for (const stmt of stmts) {
        if (statementContainsAwait(stmt)) active.length = 0;
        for (const ob of active) {
          if (!ob.tracked && matchesTrackChildStmt(stmt, ob, imports, shadowed, constStrings)) {
            ob.tracked = true;
            trackedSpawnCalls.add(ob.call);
          }
        }
        if (stmt.type === "VariableDeclaration") {
          for (const decl of (stmt.declarations as AstNode[] | undefined) ?? []) {
            const init = unwrap(decl.init);
            if (init && isSpawnCall(init, shadowed)) {
              const ob: SpawnObligation = { call: init, resultVars: new Set(), childVars: new Set(), detachedVars: new Set(), tracked: false };
              bindSpawnResult(active, decl.id, ob);
              active.push(ob);
            } else {
              propagateSpawnAlias(active, decl.id, decl.init);
            }
            analyzeNested(decl.init, shadowed);
          }
        } else if (stmt.type === "ExpressionStatement") {
          const expr = unwrap(stmt.expression);
          if (expr?.type === "AssignmentExpression" && expr.operator === "=") {
            const rhs = unwrap(expr.right);
            if (rhs && isSpawnCall(rhs, shadowed)) {
              const ob: SpawnObligation = { call: rhs, resultVars: new Set(), childVars: new Set(), detachedVars: new Set(), tracked: false };
              bindSpawnResult(active, expr.left, ob);
              active.push(ob);
            } else {
              propagateSpawnAlias(active, expr.left, expr.right);
            }
            analyzeNested(expr.right, shadowed);
          } else {
            analyzeNested(stmt.expression, shadowed);
          }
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

function isFeishuSdkPackage(spec: string | undefined): spec is string {
  return spec !== undefined && (spec === FEISHU_SDK_PKG || spec.startsWith(`${FEISHU_SDK_PKG}/`));
}

function resolvesToFeishuSdk(file: string, spec: string | undefined): boolean {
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
    if (
      !source.includes(FEISHU_SDK_PKG)
      && !source.includes("node-sdk")
      && !source.includes("/sdk")
      && !DYNAMIC_MODULE_LOAD_PREFILTER.test(source)
    ) continue;
    const { program, errors } = parseSync(file, source);
    if (errors.length > 0) throw new Error(`${file} does not parse: ${errors[0]!.message}`);
    const body = (program.body as unknown as AstNode[]) ?? [];
    for (const stmt of body) {
      if (stmt.type === "ImportDeclaration" && stmt.importKind !== "type" && hasRuntimeImportSpecifiers(stmt)) {
        const spec = (stmt.source as { value?: string } | undefined)?.value;
        if (isFeishuSdkPackage(spec) && file !== FEISHU_SDK_FILE) violations.push(`${file} imports ${spec} outside ${FEISHU_SDK_FILE}`);
        if (resolvesToFeishuSdk(file, spec)) violations.push(`${file} statically imports ${FEISHU_SDK_FILE}; use dynamic import() so daemons without Feishu skip loading the SDK`);
      } else if (stmt.type === "ExportNamedDeclaration" && stmt.exportKind !== "type" && stmt.source) {
        const spec = (stmt.source as { value?: string } | undefined)?.value;
        const specifiers = (stmt.specifiers as AstNode[] | undefined) ?? [];
        if (specifiers.some((item) => item.exportKind !== "type")) {
          if (isFeishuSdkPackage(spec) && file !== FEISHU_SDK_FILE) violations.push(`${file} re-exports ${spec} outside ${FEISHU_SDK_FILE}`);
          if (resolvesToFeishuSdk(file, spec)) violations.push(`${file} statically re-exports ${FEISHU_SDK_FILE}`);
        }
      } else if (stmt.type === "ExportAllDeclaration" && stmt.exportKind !== "type") {
        const spec = (stmt.source as { value?: string } | undefined)?.value;
        if (isFeishuSdkPackage(spec) && file !== FEISHU_SDK_FILE) violations.push(`${file} re-exports ${spec} outside ${FEISHU_SDK_FILE}`);
        if (resolvesToFeishuSdk(file, spec)) violations.push(`${file} statically re-exports ${FEISHU_SDK_FILE}`);
      }
    }
    const loads = collectDynamicModuleLoads(program as unknown as AstNode);
    for (const { spec, topLevel } of loads.imports) {
      if (isFeishuSdkPackage(spec) && file !== FEISHU_SDK_FILE) {
        violations.push(`${file} dynamically imports ${spec} outside ${FEISHU_SDK_FILE}`);
      }
      if (topLevel && resolvesToFeishuSdk(file, spec)) {
        violations.push(`${file} eagerly imports ${FEISHU_SDK_FILE} at module top level; keep dynamic import() inside a lazy adapter function`);
      }
    }
    for (const spec of loads.requires) {
      if (isFeishuSdkPackage(spec) && file !== FEISHU_SDK_FILE) {
        violations.push(`${file} requires ${spec} outside ${FEISHU_SDK_FILE}`);
      }
      if (resolvesToFeishuSdk(file, spec)) {
        violations.push(`${file} requires ${FEISHU_SDK_FILE}`);
      }
    }
  }
  return violations.sort();
}

describe("RESOURCE_REGISTRY structural guard", () => {
  it("registers every module that creates a temp directory, so each one names who removes it", () => {
    const owners = new Set(
      RESOURCE_REGISTRY.filter((e) => e.kind === "temp_dir").flatMap((e) => e.owner.split(",").map((part) => part.trim())),
    );
    const creators = productionSourceFiles().filter((file) => /\bmkdtemp(Sync)?\(/.test(readFileSync(join(REPO_ROOT, file), "utf8")));
    expect(creators.length).toBeGreaterThan(0);
    expect(creators.filter((file) => !owners.has(file))).toEqual([]);
  });

  it("constructs every ENV_SESSION_OWNER_TAG token through process-tag.ts so active processes are not misreported as leaked", () => {
    const sources = new Map(productionSourceFiles().map((file) => [file, readFileSync(join(REPO_ROOT, file), "utf8")]));
    expect(findRawOwnerTagBuilders(sources)).toEqual([]);
  });

  it("flags raw owner tag builders, upstream token helpers, wrong builder imports, and hand-concatenated parent chains", () => {
    const sample = new Map<string, string>([
      [
        "src/daemon/launch.ts",
        'import { makeSessionOwnerTag } from "./platform/index.ts"; export function f(id: number, tagNonce: string) { const ownerEnv = makeSessionOwnerTag(id, tagNonce); return { [ENV_SESSION_OWNER_TAG]: ownerEnv }; }',
      ],
      [
        "src/daemon/watches/valid.ts",
        'import { makeWatchOwnerTag as buildTag } from "../platform/process-tag.ts"; export function f(id: number, nonce: string, parent?: string) { return { [ENV_SESSION_OWNER_TAG]: buildTag(id, nonce, parent) }; }',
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
        "src/daemon/watches/raw-session-nonce.ts",
        "export function f(job: { watchId: number }, options: { sessionTagNonce: string }) { const ownTag = `watch${job.watchId}:${options.sessionTagNonce}`; return { [ENV_SESSION_OWNER_TAG]: ownTag }; }",
      ],
      [
        "src/daemon/watches/raw-plain-nonce.ts",
        "export function f(id: number, nonce: string) { const ownTag = `job${id}:${nonce}`; return { [ENV_SESSION_OWNER_TAG]: ownTag }; }",
      ],
      [
        "src/daemon/resources/raw-upstream.ts",
        "export const watchOwnerToken = (watchId: number, nonce: string): string => `watch${watchId}:${nonce}`;",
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
        'import { makeWatchOwnerTag } from "./fake-builder-def.ts"; export function f(id: number, nonce: string) { return { [ENV_SESSION_OWNER_TAG]: makeWatchOwnerTag(id, nonce) }; }',
      ],
      [
        "src/daemon/watches/hand-chain.ts",
        'import { makeWatchOwnerTag } from "../platform/index.ts"; export function f(id: number, nonce: string, parentTag?: string) { const ownTag = makeWatchOwnerTag(id, nonce); return { [ENV_SESSION_OWNER_TAG]: parentTag ? `${parentTag},${ownTag}` : ownTag }; }',
      ],
      ["src/daemon/inline-tag.ts", "const env = { [ENV_SESSION_OWNER_TAG]: `job${id}:${nonce}` };"],
    ]);
    expect(findRawOwnerTagBuilders(sample)).toEqual([
      "src/daemon/fake-builder-def.ts",
      "src/daemon/inline-tag.ts",
      "src/daemon/resources/raw-helper.ts",
      "src/daemon/resources/raw-upstream.ts",
      "src/daemon/watches/hand-chain.ts",
      "src/daemon/watches/raw-plain-nonce.ts",
      "src/daemon/watches/raw-session-nonce.ts",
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

  it("routes async daemon and vendor child processes through tracked spawn helpers outside the shrinking low-level allowlist", () => {
    const sources = new Map(productionSourceFiles().map((file) => [file, readFileSync(join(REPO_ROOT, file), "utf8")]));
    const hits = findRawAsyncChildProcessModules(sources);
    expect(hits.filter((file) => !RAW_CHILD_PROCESS_ALLOWLIST.has(file))).toEqual([]);
    expect([...RAW_CHILD_PROCESS_ALLOWLIST].filter((file) => !hits.includes(file))).toEqual([]);
  });

  it("flags raw async child_process imports, re-exports, and requires while allowing type-only and sync imports", () => {
    const sample = new Map<string, string>([
      ["src/daemon/provider-manager/raw-exec.ts", 'import { execFile } from "node:child_process"; export const run = execFile;'],
      ["src/daemon/quota/raw-alias.ts", 'import { spawn as s } from "child_process"; export const run = s;'],
      ["src/vendors/codex/raw-ns.ts", 'import * as cp from "node:child_process"; export const run = cp.spawn;'],
      ["src/daemon/setup/raw-req.ts", 'const cp = require("node:child_process"); export const run = cp;'],
      ["src/daemon/watches/raw-dyn.ts", 'export const load = () => import("node:child_process");'],
      ["src/daemon/provider-manager/raw-reexport-named.ts", 'export { execFile as rawExecFile } from "node:child_process";'],
      ["src/daemon/provider-manager/raw-reexport-default.ts", 'export { default as cp } from "node:child_process";'],
      ["src/daemon/provider-manager/raw-reexport-all.ts", 'export * from "node:child_process";'],
      ["src/daemon/provider-manager/raw-reexport-ns.ts", 'export * as cp from "child_process";'],
      ["src/daemon/provider-manager/raw-createreq.ts", 'import { createRequire } from "node:module"; const req = createRequire(import.meta.url); export const run = () => req("node:child_process");'],
      ["src/daemon/provider-manager/raw-createreq-alias.ts", 'import { createRequire as makeReq } from "module"; export const run = () => makeReq(import.meta.url)("child_process");'],
      ["src/daemon/provider-manager/raw-createreq-ns.ts", 'import * as mod from "node:module"; const r = mod.createRequire(import.meta.url); export const run = () => r("node:child_process");'],
      ["src/daemon/provider-manager/raw-named-default.ts", 'import { default as cp } from "node:child_process"; export const run = () => cp.execFile("echo", ["hi"]);'],
      ["src/daemon/provider-manager/raw-createreq-named-default.ts", 'import { default as mod } from "node:module"; export const run = () => mod.createRequire(import.meta.url)("node:child_process");'],
      ["src/daemon/provider-manager/raw-createreq-ns-default.ts", 'import * as mod from "node:module"; export const run = () => mod.default.createRequire(import.meta.url)("node:child_process");'],
      ["src/daemon/provider-manager/raw-createreq-ns-computed-default.ts", 'import * as mod from "node:module"; export const run = () => mod["default"].createRequire(import.meta.url)("child_process");'],
      ["src/daemon/provider-manager/raw-createreq-destructure-default.ts", 'import * as mod from "node:module"; const { default: { createRequire: mkReq } } = mod; export const run = () => mkReq(import.meta.url)("node:child_process");'],
      ["src/daemon/provider-manager/raw-createreq-module.ts", 'import { Module } from "node:module"; export const run = () => Module.createRequire(import.meta.url)("node:child_process");'],
      ["src/daemon/provider-manager/raw-createreq-ns-module.ts", 'import * as mod from "node:module"; export const run = () => mod.Module.createRequire(import.meta.url)("node:child_process");'],
      ["src/daemon/provider-manager/raw-split-createreq.ts", 'import { createRequire } from "node:module"; const req = createRequire(import.meta.url); export const run = () => req("node:child_" + "process");'],
      ["src/daemon/provider-manager/raw-split-const-chain.ts", 'import { createRequire } from "node:module"; const a = "node:child_"; const b = a + "process"; const req = createRequire(import.meta.url); export const run = () => req(b);'],
      ["src/daemon/provider-manager/raw-split-builtin.ts", 'export const run = () => process.getBuiltinModule("node:child_" + "process");'],
      ["src/daemon/provider-manager/raw-builtin-process-named.ts", 'import { getBuiltinModule } from "node:process"; export const run = () => getBuiltinModule("node:child_process");'],
      ["src/daemon/provider-manager/raw-builtin-process-named-default.ts", 'import { default as proc } from "node:process"; export const run = () => proc.getBuiltinModule("node:child_process");'],
      ["src/daemon/provider-manager/raw-builtin-process-ns-default.ts", 'import * as proc from "node:process"; export const run = () => proc.default.getBuiltinModule("node:child_process");'],
      ["src/daemon/provider-manager/raw-split-import.ts", 'export const run = () => import("node:child_" + "process");'],
      ["src/daemon/provider-manager/raw-split-require.ts", 'export const run = () => require("child_" + "process");'],
      ["src/daemon/provider-manager/raw-builtin.ts", 'export const run = () => process.getBuiltinModule("node:child_process");'],
      ["src/daemon/provider-manager/ok-types.ts", 'import type { ChildProcess } from "node:child_process"; export type P = ChildProcess;'],
      ["src/daemon/provider-manager/ok-named-default-type.ts", 'import { type default as Cp } from "node:child_process"; export type P = Cp;'],
      ["src/daemon/provider-manager/ok-reexport-types.ts", 'export type { ChildProcess } from "node:child_process"; export { type SpawnOptions, execFileSync } from "node:child_process";'],
      ["src/daemon/driver/ok-sync.ts", 'import { execFileSync, spawnSync } from "node:child_process"; export { execFileSync, spawnSync };'],
      ["src/daemon/driver/ok-comment.ts", '// import { execFile } from "node:child_process";\nexport const x = 1;'],
    ]);
    expect(findRawAsyncChildProcessModules(sample)).toEqual([
      "src/daemon/provider-manager/raw-builtin-process-named-default.ts",
      "src/daemon/provider-manager/raw-builtin-process-named.ts",
      "src/daemon/provider-manager/raw-builtin-process-ns-default.ts",
      "src/daemon/provider-manager/raw-builtin.ts",
      "src/daemon/provider-manager/raw-createreq-alias.ts",
      "src/daemon/provider-manager/raw-createreq-destructure-default.ts",
      "src/daemon/provider-manager/raw-createreq-module.ts",
      "src/daemon/provider-manager/raw-createreq-named-default.ts",
      "src/daemon/provider-manager/raw-createreq-ns-computed-default.ts",
      "src/daemon/provider-manager/raw-createreq-ns-default.ts",
      "src/daemon/provider-manager/raw-createreq-ns-module.ts",
      "src/daemon/provider-manager/raw-createreq-ns.ts",
      "src/daemon/provider-manager/raw-createreq.ts",
      "src/daemon/provider-manager/raw-exec.ts",
      "src/daemon/provider-manager/raw-named-default.ts",
      "src/daemon/provider-manager/raw-reexport-all.ts",
      "src/daemon/provider-manager/raw-reexport-default.ts",
      "src/daemon/provider-manager/raw-reexport-named.ts",
      "src/daemon/provider-manager/raw-reexport-ns.ts",
      "src/daemon/provider-manager/raw-split-builtin.ts",
      "src/daemon/provider-manager/raw-split-const-chain.ts",
      "src/daemon/provider-manager/raw-split-createreq.ts",
      "src/daemon/provider-manager/raw-split-import.ts",
      "src/daemon/provider-manager/raw-split-require.ts",
      "src/daemon/quota/raw-alias.ts",
      "src/daemon/setup/raw-req.ts",
      "src/daemon/watches/raw-dyn.ts",
      "src/vendors/codex/raw-ns.ts",
    ]);
  });

  it("tracks every production spawnOwnedProcess call via trackChild with its detached flag", () => {
    const sources = new Map(productionSourceFiles().map((file) => [file, readFileSync(join(REPO_ROOT, file), "utf8")]));
    expect(findUntrackedSpawnOwnedProcessCalls(sources)).toEqual([]);
  });

  it("flags untracked spawnOwnedProcess calls, missing detached flags, conditional tracking, await gaps, fake trackChild, and re-exports", () => {
    const sample = new Map<string, string>([
      [
        "src/daemon/watches/ok-direct.ts",
        'import { spawnOwnedProcess } from "../platform/index.ts"; import { trackChild } from "../process-ledger.ts"; export function f() { const { child, detached } = spawnOwnedProcess("echo", ["hi"]); trackChild(child, "watch:1", { detached }); return child; }',
      ],
      [
        "src/daemon/watches/ok-try.ts",
        'import { spawnOwnedProcess } from "../platform/index.ts"; import { trackChild } from "../process-ledger.ts"; export function f() { let spawned; try { spawned = spawnOwnedProcess("echo", ["hi"]); } catch { return; } const { child, detached } = spawned; trackChild(child, "watch:2", { detached }); }',
      ],
      [
        "src/daemon/watches/ok-ns-unrelated.ts",
        'import * as plat from "../platform/index.ts"; export function f(p: string) { return plat.normalizePathForComparison(p); }',
      ],
      [
        "src/daemon/watches/ok-ns-computed-tracked.ts",
        'import * as plat from "../platform/index.ts"; import { trackChild } from "../process-ledger.ts"; export function f() { const { child, detached } = plat["spawnOwnedProcess"]("echo", ["hi"]); trackChild(child, "watch:3", { detached }); return child; }',
      ],
      [
        "src/daemon/provider-manager/untracked-probe.ts",
        'import { spawnOwnedProcess } from "../platform/index.ts"; export function f() { return spawnOwnedProcess("echo", ["hi"]); }',
      ],
      [
        "src/daemon/provider-manager/missing-detached.ts",
        'import { spawnOwnedProcess } from "../platform/index.ts"; import { trackChild } from "../process-ledger.ts"; export function f() { const { child } = spawnOwnedProcess("echo", ["hi"]); trackChild(child, "probe:x"); }',
      ],
      [
        "src/daemon/provider-manager/wrong-detached.ts",
        'import { spawnOwnedProcess } from "../platform/index.ts"; import { trackChild } from "../process-ledger.ts"; export function f() { const { child } = spawnOwnedProcess("echo", ["hi"]); trackChild(child, "probe:x", { detached: false }); }',
      ],
      [
        "src/daemon/provider-manager/conditional-track.ts",
        'import { spawnOwnedProcess } from "../platform/index.ts"; import { trackChild } from "../process-ledger.ts"; export function f(ok: boolean) { const { child, detached } = spawnOwnedProcess("echo", ["hi"]); if (ok) trackChild(child, "probe:x", { detached }); }',
      ],
      [
        "src/daemon/provider-manager/await-gap.ts",
        'import { spawnOwnedProcess } from "../platform/index.ts"; import { trackChild } from "../process-ledger.ts"; export async function f() { const { child, detached } = spawnOwnedProcess("echo", ["hi"]); await Promise.resolve(); trackChild(child, "probe:x", { detached }); }',
      ],
      [
        "src/daemon/provider-manager/fake-track.ts",
        'import { spawnOwnedProcess } from "../platform/index.ts"; function trackChild(_c: unknown, _p: string, _o: unknown) {} export function f() { const { child, detached } = spawnOwnedProcess("echo", ["hi"]); trackChild(child, "probe:x", { detached }); }',
      ],
      [
        "src/daemon/provider-manager/second-untracked.ts",
        'import { spawnOwnedProcess } from "../platform/index.ts"; import { trackChild } from "../process-ledger.ts"; export function f() { const a = spawnOwnedProcess("echo", ["1"]); trackChild(a.child, "probe:1", { detached: a.detached }); const b = spawnOwnedProcess("echo", ["2"]); return b.child; }',
      ],
      [
        "src/daemon/provider-manager/reexport-spawn.ts",
        'export { spawnOwnedProcess } from "../platform/index.ts";',
      ],
      [
        "src/daemon/provider-manager/ns-untracked.ts",
        'import * as plat from "../platform/index.ts"; export function f() { return plat.spawnOwnedProcess("echo", ["hi"]); }',
      ],
      [
        "src/daemon/provider-manager/ns-destructure.ts",
        'import * as plat from "../platform/index.ts"; export function f() { const { spawnOwnedProcess } = plat; return spawnOwnedProcess("echo", ["hi"]); }',
      ],
      [
        "src/daemon/provider-manager/ns-computed-untracked.ts",
        'import * as plat from "../platform/index.ts"; export function f() { return plat["spawnOwnedProcess"]("echo", ["hi"]); }',
      ],
      [
        "src/daemon/provider-manager/ns-template-untracked.ts",
        'import * as plat from "../platform/index.ts"; export function f() { return plat[`spawnOwnedProcess`]("echo", ["hi"]); }',
      ],
      [
        "src/daemon/provider-manager/ns-alias.ts",
        'import * as plat from "../platform/index.ts"; export function f() { const p = plat; return p.spawnOwnedProcess("echo", ["hi"]); }',
      ],
      [
        "src/daemon/provider-manager/ns-dynamic-index.ts",
        'import * as plat from "../platform/index.ts"; export function f(k: "spawnOwnedProcess") { return plat[k]("echo", ["hi"]); }',
      ],
      [
        "src/daemon/provider-manager/ns-computed-value-alias.ts",
        'import * as plat from "../platform/index.ts"; export function f() { const fn = plat["spawnOwnedProcess"]; return fn("echo", ["hi"]); }',
      ],
      [
        "src/daemon/provider-manager/value-alias.ts",
        'import { spawnOwnedProcess } from "../platform/index.ts"; export function f() { const fn = spawnOwnedProcess; return fn("echo", ["hi"]); }',
      ],
      [
        "src/daemon/provider-manager/spread-override.ts",
        'import { spawnOwnedProcess } from "../platform/index.ts"; import { trackChild } from "../process-ledger.ts"; export function f(extra: Record<string, boolean>) { const { child, detached } = spawnOwnedProcess("echo", ["hi"]); trackChild(child, "probe:x", { detached, ...extra }); }',
      ],
      [
        "src/daemon/provider-manager/dyn-createreq-module.ts",
        'import { Module } from "node:module"; export const f = () => Module.createRequire(import.meta.url)("../platform/index.ts");',
      ],
      [
        "src/daemon/provider-manager/dyn-createreq-ns-module.ts",
        'import * as mod from "node:module"; export const f = () => mod.Module.createRequire(import.meta.url)("../platform/index.ts");',
      ],
    ]);
    expect(findUntrackedSpawnOwnedProcessCalls(sample)).toEqual([
      "src/daemon/provider-manager/await-gap.ts:1 calls spawnOwnedProcess without immediately tracking child and detached via trackChild",
      "src/daemon/provider-manager/conditional-track.ts:1 calls spawnOwnedProcess without immediately tracking child and detached via trackChild",
      "src/daemon/provider-manager/dyn-createreq-module.ts dynamically loads spawnOwnedProcess from src/daemon/platform/index.ts",
      "src/daemon/provider-manager/dyn-createreq-ns-module.ts dynamically loads spawnOwnedProcess from src/daemon/platform/index.ts",
      "src/daemon/provider-manager/fake-track.ts:1 calls spawnOwnedProcess without immediately tracking child and detached via trackChild",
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
    const sources = new Map(productionSourceFiles().map((file) => [file, readFileSync(join(REPO_ROOT, file), "utf8")]));
    expect(findFeishuSdkBoundaryViolations(sources)).toEqual([]);
  });

  it("does not load @larksuiteoapi/node-sdk or feishu/sdk.ts at runtime when starting a daemon without Feishu configured", { timeout: 25_000 }, async () => {
    const probeScript = [
      'import { createRequire, registerHooks } from "node:module";',
      'import { mkdtempSync, rmSync } from "node:fs";',
      'import { tmpdir } from "node:os";',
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
      'const { ENV_HOME, ENV_PORT, VENDOR_LIST } = await import(pathToFileURL(join(root, "src/shared/index.ts")).href);',
      'const dir = mkdtempSync(join(tmpdir(), "bw-sdk-"));',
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

  it("flags direct/subpath Feishu SDK imports, createRequire, static sdk.ts imports, and eager top-level dynamic imports while allowing lazy adapters", () => {
    const sample = new Map<string, string>([
      ["src/daemon/feishu/sdk.ts", 'import * as lark from "@larksuiteoapi/node-sdk"; export const ok = lark;'],
      ["src/daemon/feishu/context.ts", 'import type { registerFeishuApp } from "./sdk.ts"; export const load = async () => (await import("./sdk.ts")).createFeishuSdkTransport;'],
      ["src/daemon/feishu/bad-pkg.ts", 'import * as lark from "@larksuiteoapi/node-sdk"; export const x = lark;'],
      ["src/daemon/feishu/bad-subpath-import.ts", 'import * as lark from "@larksuiteoapi/node-sdk/lib/index.js"; export const x = lark;'],
      ["src/daemon/feishu/bad-subpath-reexport.ts", 'export { Client } from "@larksuiteoapi/node-sdk/lib/index.js";'],
      ["src/daemon/feishu/bad-subpath-dyn.ts", 'export const load = () => import("@larksuiteoapi/node-sdk/lib/index.js");'],
      ["src/daemon/feishu/bad-createreq.ts", 'import { createRequire } from "node:module"; const req = createRequire(import.meta.url); export const load = () => req("@larksuiteoapi/node-sdk");'],
      ["src/daemon/feishu/bad-createreq-subpath.ts", 'import * as mod from "module"; export const load = () => mod.createRequire(import.meta.url)("@larksuiteoapi/node-sdk/lib/index.js");'],
      ["src/daemon/feishu/bad-named-default-pkg.ts", 'import { default as lark } from "@larksuiteoapi/node-sdk"; export const x = lark;'],
      ["src/daemon/feishu/bad-createreq-named-default.ts", 'import { default as mod } from "node:module"; export const load = () => mod.createRequire(import.meta.url)("@larksuiteoapi/node-sdk");'],
      ["src/daemon/feishu/bad-createreq-ns-default.ts", 'import * as mod from "node:module"; export const load = () => mod.default.createRequire(import.meta.url)("@larksuiteoapi/node-sdk");'],
      ["src/daemon/feishu/bad-createreq-ns-computed-default.ts", 'import * as mod from "node:module"; export const load = () => mod["default"].createRequire(import.meta.url)("@larksuiteoapi/node-sdk/lib/index.js");'],
      ["src/daemon/feishu/bad-createreq-module.ts", 'import { Module } from "node:module"; export const load = () => Module.createRequire(import.meta.url)("@larksuiteoapi/node-sdk");'],
      ["src/daemon/feishu/bad-createreq-ns-module.ts", 'import * as mod from "node:module"; export const load = () => mod.Module.createRequire(import.meta.url)("@larksuiteoapi/node-sdk");'],
      ["src/daemon/feishu/bad-split-createreq.ts", 'import { createRequire } from "node:module"; const req = createRequire(import.meta.url); export const load = () => req("@larksuiteoapi/" + "node-" + "sdk");'],
      ["src/daemon/feishu/bad-static.ts", 'import { createFeishuSdkTransport } from "./sdk.ts"; export const x = createFeishuSdkTransport;'],
      ["src/daemon/feishu/bad-reexport.ts", 'export { createFeishuSdkTransport } from "./sdk.ts";'],
      ["src/daemon/feishu/bad-top-level-dyn.ts", 'void import("./sdk.ts"); export const x = 1;'],
      ["src/daemon/feishu/bad-top-level-iife.ts", 'void (async () => { await import("./sdk.js"); })(); export const x = 1;'],
      ["src/daemon/daemon.ts", 'import { registerFeishuApp } from "./feishu/sdk.ts"; export const x = registerFeishuApp;'],
      ["src/daemon/bad-daemon-top-dyn.ts", 'export const sdkPromise = import("./feishu/sdk.ts");'],
    ]);
    expect(findFeishuSdkBoundaryViolations(sample)).toEqual([
      "src/daemon/bad-daemon-top-dyn.ts eagerly imports src/daemon/feishu/sdk.ts at module top level; keep dynamic import() inside a lazy adapter function",
      "src/daemon/daemon.ts statically imports src/daemon/feishu/sdk.ts; use dynamic import() so daemons without Feishu skip loading the SDK",
      "src/daemon/feishu/bad-createreq-module.ts requires @larksuiteoapi/node-sdk outside src/daemon/feishu/sdk.ts",
      "src/daemon/feishu/bad-createreq-named-default.ts requires @larksuiteoapi/node-sdk outside src/daemon/feishu/sdk.ts",
      "src/daemon/feishu/bad-createreq-ns-computed-default.ts requires @larksuiteoapi/node-sdk/lib/index.js outside src/daemon/feishu/sdk.ts",
      "src/daemon/feishu/bad-createreq-ns-default.ts requires @larksuiteoapi/node-sdk outside src/daemon/feishu/sdk.ts",
      "src/daemon/feishu/bad-createreq-ns-module.ts requires @larksuiteoapi/node-sdk outside src/daemon/feishu/sdk.ts",
      "src/daemon/feishu/bad-createreq-subpath.ts requires @larksuiteoapi/node-sdk/lib/index.js outside src/daemon/feishu/sdk.ts",
      "src/daemon/feishu/bad-createreq.ts requires @larksuiteoapi/node-sdk outside src/daemon/feishu/sdk.ts",
      "src/daemon/feishu/bad-named-default-pkg.ts imports @larksuiteoapi/node-sdk outside src/daemon/feishu/sdk.ts",
      "src/daemon/feishu/bad-pkg.ts imports @larksuiteoapi/node-sdk outside src/daemon/feishu/sdk.ts",
      "src/daemon/feishu/bad-reexport.ts statically re-exports src/daemon/feishu/sdk.ts",
      "src/daemon/feishu/bad-split-createreq.ts requires @larksuiteoapi/node-sdk outside src/daemon/feishu/sdk.ts",
      "src/daemon/feishu/bad-static.ts statically imports src/daemon/feishu/sdk.ts; use dynamic import() so daemons without Feishu skip loading the SDK",
      "src/daemon/feishu/bad-subpath-dyn.ts dynamically imports @larksuiteoapi/node-sdk/lib/index.js outside src/daemon/feishu/sdk.ts",
      "src/daemon/feishu/bad-subpath-import.ts imports @larksuiteoapi/node-sdk/lib/index.js outside src/daemon/feishu/sdk.ts",
      "src/daemon/feishu/bad-subpath-reexport.ts re-exports @larksuiteoapi/node-sdk/lib/index.js outside src/daemon/feishu/sdk.ts",
      "src/daemon/feishu/bad-top-level-dyn.ts eagerly imports src/daemon/feishu/sdk.ts at module top level; keep dynamic import() inside a lazy adapter function",
      "src/daemon/feishu/bad-top-level-iife.ts eagerly imports src/daemon/feishu/sdk.ts at module top level; keep dynamic import() inside a lazy adapter function",
    ]);
  });

  it("finds registered entries by kind and target via findResourceEntry", () => {
    const msgEntry = findResourceEntry("sqlite_table", "messages");
    expect(msgEntry).toMatchObject({ id: "table:messages", kind: "sqlite_table", target: "messages", growth: "growing" });
    expect(findResourceEntry("sqlite_table", "nonexistent_table")).toBeNull();
    expect(findResourceEntry("data_dir", "messages")).toBeNull();
  });
});
