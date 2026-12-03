import { QueryClient } from "@tanstack/react-query";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { parseSync } from "oxc-parser";
import { describe, expect, it } from "vitest";
import type { AccountStatusView } from "../shared/index.ts";
import { ACCOUNT_QUERY_KEY, claimAccountTicket, commitAccountStatus, invalidateAccount, queryGenerationOf } from "./query-client.ts";

const WEB_DIR = resolve(import.meta.dirname);

// Legacy modules that write the query cache without the shared generation. The list may only shrink.
const LEGACY_UNGUARDED_WRITERS = new Set([
  "composer-suggest.ts",
  "models.tsx",
  "settings-model.ts",
]);

type AstNode = { type: string; start: number; end: number; [key: string]: unknown };
const isAstNode = (v: unknown): v is AstNode => typeof v === "object" && v !== null && typeof (v as AstNode).type === "string";
const WRAPPERS = new Set([
  "ParenthesizedExpression",
  "TSAsExpression",
  "TSInstantiationExpression",
  "TSNonNullExpression",
  "TSSatisfiesExpression",
  "TSTypeAssertion",
  "ChainExpression",
]);
const FUNC_TYPES = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"]);

function unwrap(node: unknown): AstNode | undefined {
  let current = isAstNode(node) ? node : undefined;
  while (current && WRAPPERS.has(current.type)) current = current.expression as AstNode;
  return current;
}

function staticStringValue(node: unknown): string | null {
  const expr = unwrap(node);
  if (!expr) return null;
  if (expr.type === "Literal" && typeof expr.value === "string") return expr.value;
  if (expr.type === "TemplateLiteral" && (expr.expressions as unknown[]).length === 0) {
    return (expr.quasis as AstNode[])
      .map((q) => (q.value as { raw: string; cooked?: string }).cooked ?? (q.value as { raw: string }).raw)
      .join("");
  }
  if (expr.type === "BinaryExpression" && expr.operator === "+") {
    const left = staticStringValue(expr.left);
    const right = staticStringValue(expr.right);
    return left !== null && right !== null ? left + right : null;
  }
  return null;
}

function memberPropertyName(expr: AstNode): string | null {
  if (expr.type !== "MemberExpression") return null;
  if (!expr.computed) {
    return isAstNode(expr.property) && expr.property.type === "Identifier" ? (expr.property.name as string) : null;
  }
  return staticStringValue(expr.property);
}

interface QueryGenBindings {
  readonly locals: ReadonlySet<string>;
  readonly namespaces: ReadonlySet<string>;
}

const QUERY_CLIENT_SPEC = /(?:^|\/)query-client(?:\.[cm]?[jt]s)?$/u;

function collectQueryGenBindings(file: string, program: AstNode, allowAmbient = false): QueryGenBindings {
  const locals = new Set<string>(allowAmbient || file === "query-client.ts" ? ["queryGenerationOf"] : []);
  const namespaces = new Set<string>();
  for (const stmt of (program.body as AstNode[] | undefined) ?? []) {
    if (stmt.type !== "ImportDeclaration" || stmt.importKind === "type") continue;
    const sourceSpec = isAstNode(stmt.source) && typeof stmt.source.value === "string" ? stmt.source.value : "";
    if (!allowAmbient && !QUERY_CLIENT_SPEC.test(sourceSpec)) continue;
    for (const spec of (stmt.specifiers as AstNode[] | undefined) ?? []) {
      if (spec.type === "ImportNamespaceSpecifier") {
        const local = isAstNode(spec.local) ? (spec.local.name as string | undefined) : undefined;
        if (local) namespaces.add(local);
        continue;
      }
      if (spec.type !== "ImportSpecifier" || spec.importKind === "type") continue;
      const imported = isAstNode(spec.imported) ? ((spec.imported.name ?? spec.imported.value) as string | undefined) : undefined;
      const local = isAstNode(spec.local) ? (spec.local.name as string | undefined) : undefined;
      if (imported === "queryGenerationOf" && local) locals.add(local);
    }
  }
  return { locals, namespaces };
}

function isQueryGenCall(node: unknown, bindings: QueryGenBindings): boolean {
  const call = unwrap(node);
  if (call?.type !== "CallExpression") return false;
  const callee = unwrap(call.callee);
  if (callee?.type === "Identifier") return bindings.locals.has(callee.name as string);
  if (callee?.type === "MemberExpression" && memberPropertyName(callee) === "queryGenerationOf") {
    const obj = unwrap(callee.object);
    return obj?.type === "Identifier" && bindings.namespaces.has(obj.name as string);
  }
  return false;
}

function isQueryGenParam(param: unknown): string | null {
  const node = isAstNode(param) ? param : undefined;
  if (node?.type !== "Identifier") return null;
  const ann = (node.typeAnnotation as AstNode | undefined)?.typeAnnotation as AstNode | undefined;
  const typeName = ann?.type === "TSTypeReference" ? (ann.typeName as AstNode | undefined) : undefined;
  return typeName?.type === "Identifier" && typeName.name === "QueryGeneration" ? (node.name as string) : null;
}

function memberProp(node: unknown, names: ReadonlySet<string>): { object: string; prop: string } | null {
  const expr = unwrap(node);
  if (expr?.type !== "MemberExpression") return null;
  const prop = memberPropertyName(expr);
  if (prop === null) return null;
  const obj = unwrap(expr.object);
  if (obj?.type !== "Identifier" || !names.has(obj.name as string)) return null;
  return { object: obj.name as string, prop };
}

function isGenWrite(node: AstNode, genNames: ReadonlySet<string>, bindings: QueryGenBindings): boolean {
  if (node.type !== "UpdateExpression" && node.type !== "AssignmentExpression") return false;
  const target = unwrap(node.type === "UpdateExpression" ? node.argument : node.left);
  if (target?.type !== "MemberExpression" || memberPropertyName(target) !== "gen") return false;
  const obj = unwrap(target.object);
  return (obj?.type === "Identifier" && genNames.has(obj.name as string)) || isQueryGenCall(obj, bindings);
}

function paramIdentifierName(raw: unknown): string | null {
  const p = isAstNode(raw) && raw.type === "AssignmentPattern" ? raw.left : raw;
  return isAstNode(p) && p.type === "Identifier" ? (p.name as string) : null;
}

function functionMutatesParamGen(fn: AstNode, bindings: QueryGenBindings): boolean {
  const paramNames = new Set<string>();
  for (const raw of (fn.params as unknown[] | undefined) ?? []) {
    const name = paramIdentifierName(raw);
    if (name) paramNames.add(name);
  }
  if (paramNames.size === 0) return false;
  let writes = false;
  const visit = (node: unknown, active: ReadonlySet<string>): void => {
    if (writes) return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item, active);
      return;
    }
    if (!isAstNode(node)) return;
    if (node.type.startsWith("TS") && !WRAPPERS.has(node.type)) return;
    if (FUNC_TYPES.has(node.type) && node !== fn) {
      const next = new Set(active);
      for (const raw of (node.params as unknown[] | undefined) ?? []) {
        const name = paramIdentifierName(raw);
        if (name) next.delete(name);
      }
      visit(node.body, next);
      return;
    }
    if (isGenWrite(node, active, bindings)) {
      writes = true;
      return;
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === "type" || key === "start" || key === "end") continue;
      visit(value, active);
    }
  };
  visit(fn.body, paramNames);
  return writes;
}

function collectGenAdvancerHelpers(program: AstNode, bindings: QueryGenBindings): Set<string> {
  const helpers = new Set<string>();
  const inspect = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) inspect(item);
      return;
    }
    if (!isAstNode(node)) return;
    if (node.type === "FunctionDeclaration" && isAstNode(node.id) && node.id.type === "Identifier") {
      if (functionMutatesParamGen(node, bindings)) helpers.add(node.id.name as string);
    } else if (node.type === "VariableDeclarator" && isAstNode(node.id) && node.id.type === "Identifier") {
      const init = unwrap(node.init);
      if (init && FUNC_TYPES.has(init.type) && functionMutatesParamGen(init, bindings)) {
        helpers.add(node.id.name as string);
      }
    }
    if (node.type === "Program" || node.type === "ExportNamedDeclaration" || node.type === "VariableDeclaration") {
      for (const [key, value] of Object.entries(node)) {
        if (key === "type" || key === "start" || key === "end") continue;
        inspect(value);
      }
    }
  };
  inspect(program);
  return helpers;
}

function lineOf(source: string, offset: number): number {
  return source.slice(0, offset).split("\n").length;
}

function nonMonotonicGenerationWrites(file: string, source: string): string[] {
  if (!source.includes("queryGenerationOf")) return [];
  const { program, errors } = parseSync(file, source);
  if (errors.length > 0) throw new Error(`${file} does not parse: ${errors[0]!.message}`);
  const queryGenBindings = collectQueryGenBindings(file, program as unknown as AstNode, true);

  const directLatestIncrements: number[] = [];
  const unsafeWithDecoupledLatest: { line: number; detail: string }[] = [];
  let hasDecoupledLatestWrite = false;

  function scanScope(node: unknown, inheritedGen: ReadonlySet<string>): void {
    const genNames = new Set(inheritedGen);
    const genSnapshotLocals = new Set<string>();
    let writesGen = false;
    let writesLatest = false;

    function visit(current: unknown): void {
      if (Array.isArray(current)) return current.forEach(visit);
      if (!isAstNode(current)) return;

      if (FUNC_TYPES.has(current.type) && current !== node) {
        const nextGen = new Set(genNames);
        for (const raw of (current.params as unknown[] | undefined) ?? []) {
          const p = isAstNode(raw) && raw.type === "AssignmentPattern" ? raw.left : raw;
          const genParam = isQueryGenParam(p);
          if (genParam) nextGen.add(genParam);
          else if (isAstNode(p) && p.type === "Identifier") nextGen.delete(p.name as string);
        }
        scanScope(current, nextGen);
        return;
      }

      if (current.type === "VariableDeclarator" && isAstNode(current.id) && current.id.type === "Identifier") {
        const name = current.id.name as string;
        if (isQueryGenCall(current.init, queryGenBindings)) {
          genNames.add(name);
        } else {
          genNames.delete(name);
          const read = memberProp(current.init, genNames);
          if (read?.prop === "gen") genSnapshotLocals.add(name);
          else genSnapshotLocals.delete(name);
        }
      }

      if (current.type === "UpdateExpression") {
        const target = memberProp(current.argument, genNames);
        if (target?.prop === "latest") {
          writesLatest = true;
          directLatestIncrements.push(lineOf(source, current.start));
        } else if (target?.prop === "gen") {
          writesGen = true;
          unsafeWithDecoupledLatest.push({ line: lineOf(source, current.start), detail: `${target.object}.gen${current.operator}` });
        }
      }

      if (current.type === "AssignmentExpression") {
        const target = memberProp(current.left, genNames);
        if (target?.prop === "latest") {
          writesLatest = true;
          const rhs = unwrap(current.right);
          const rhsMember = memberProp(rhs, genNames);
          if (current.operator !== "=") {
            directLatestIncrements.push(lineOf(source, current.start));
          } else if (rhs?.type === "BinaryExpression" && (rhs.operator === "+" || rhs.operator === "-") && (memberProp(rhs.left, genNames)?.prop === "latest" || memberProp(rhs.right, genNames)?.prop === "latest")) {
            directLatestIncrements.push(lineOf(source, current.start));
          } else if (rhs !== undefined && (rhsMember?.prop === "gen" || (rhs.type === "Identifier" && genSnapshotLocals.has(rhs.name as string)))) {
            unsafeWithDecoupledLatest.push({ line: lineOf(source, current.start), detail: `${target.object}.latest = ${source.slice(rhs.start, rhs.end)}` });
          }
        } else if (target?.prop === "gen") {
          writesGen = true;
          if (current.operator !== "=") {
            unsafeWithDecoupledLatest.push({ line: lineOf(source, current.start), detail: `${target.object}.gen ${current.operator} ...` });
          }
        }
      }

      for (const value of Object.values(current)) if (typeof value === "object") visit(value);
    }

    visit(node);
    if (writesLatest && !writesGen) hasDecoupledLatestWrite = true;
  }

  scanScope(program as unknown as AstNode, new Set());

  const problems: string[] = [];
  for (const line of directLatestIncrements) {
    problems.push(`${file}:${line} increments QueryGeneration.latest directly; advance from Math.max(state.gen, state.latest) + 1 so gen and latest stay strictly monotonic.`);
  }
  if (hasDecoupledLatestWrite) {
    for (const { line, detail } of unsafeWithDecoupledLatest) {
      problems.push(`${file}:${line} mutates QueryGeneration via ${detail} while another path advances .latest independently; compute next = Math.max(state.gen, state.latest) + 1 so tickets never collide or regress.`);
    }
  }
  return problems;
}

function productionSources(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...productionSources(full));
    else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) files.push(full);
  }
  return files.sort();
}

function isGenAdvancerCall(
  call: AstNode,
  genNames: ReadonlySet<string>,
  bindings: QueryGenBindings,
  genAdvancers: ReadonlySet<string>,
): boolean {
  const callee = unwrap(call.callee);
  if (callee?.type !== "Identifier" || !genAdvancers.has(callee.name as string)) return false;
  return ((call.arguments as unknown[] | undefined) ?? []).some((arg) => {
    const expr = unwrap(arg);
    return (expr?.type === "Identifier" && genNames.has(expr.name as string)) || isQueryGenCall(expr, bindings);
  });
}

function unguardedCacheWriteViolations(file: string, source: string): string[] {
  const { program, errors } = parseSync(file, source);
  if (errors.length > 0) throw new Error(`${file} does not parse: ${errors[0]!.message}`);
  const root = program as unknown as AstNode;
  const queryGenBindings = collectQueryGenBindings(file, root);
  const genAdvancers = collectGenAdvancerHelpers(root, queryGenBindings);
  const violations: string[] = [];

  function scanScope(scopeNode: AstNode, inheritedGen: ReadonlySet<string>): void {
    const genNames = new Set(inheritedGen);
    const nestedFunctions: AstNode[] = [];
    const writeLines: number[] = [];
    let advancesGen = false;

    const visit = (current: unknown, parentCallee = false): void => {
      if (Array.isArray(current)) {
        for (const item of current) visit(item);
        return;
      }
      if (!isAstNode(current)) return;
      if (current.type.startsWith("TS") && !WRAPPERS.has(current.type)) return;
      if (FUNC_TYPES.has(current.type) && current !== scopeNode) {
        nestedFunctions.push(current);
        return;
      }

      if (current.type === "VariableDeclarator" && isAstNode(current.id) && current.id.type === "Identifier") {
        const name = current.id.name as string;
        if (isQueryGenCall(current.init, queryGenBindings)) genNames.add(name);
        else genNames.delete(name);
      }

      if (isGenWrite(current, genNames, queryGenBindings)) advancesGen = true;
      if (current.type === "CallExpression") {
        if (isGenAdvancerCall(current, genNames, queryGenBindings, genAdvancers)) advancesGen = true;
        const callee = unwrap(current.callee);
        if (callee?.type === "MemberExpression" && memberPropertyName(callee) === "setQueryData") {
          writeLines.push(lineOf(source, current.start));
          visit(callee.object);
          visit(current.arguments);
          return;
        }
      }

      if (!parentCallee && current.type === "MemberExpression" && memberPropertyName(current) === "setQueryData") {
        writeLines.push(lineOf(source, current.start));
      }

      if (current.type === "ObjectPattern") {
        for (const prop of (current.properties as AstNode[] | undefined) ?? []) {
          if (prop.type !== "Property" || !isAstNode(prop.key)) continue;
          const key = prop.computed
            ? staticStringValue(prop.key)
            : prop.key.type === "Identifier"
              ? (prop.key.name as string)
              : prop.key.type === "Literal" && typeof prop.key.value === "string"
                ? prop.key.value
                : null;
          if (key === "setQueryData") writeLines.push(lineOf(source, prop.start));
        }
      }

      for (const [key, value] of Object.entries(current)) {
        if (key === "type" || key === "start" || key === "end" || key === "typeAnnotation" || key === "typeParameters" || key === "returnType") continue;
        visit(value, current.type === "CallExpression" && key === "callee");
      }
    };

    visit(scopeNode === root ? root.body : scopeNode.body);

    if (writeLines.length > 0 && !advancesGen) {
      for (const line of [...new Set(writeLines)].sort((a, b) => a - b)) {
        violations.push(`${file}:${line} writes the query cache via setQueryData without advancing queryGenerationOf in the same scope`);
      }
    }

    for (const fn of nestedFunctions) {
      const nextGen = new Set(genNames);
      for (const raw of (fn.params as unknown[] | undefined) ?? []) {
        const p = isAstNode(raw) && raw.type === "AssignmentPattern" ? raw.left : raw;
        const genParam = isQueryGenParam(p);
        if (genParam) nextGen.add(genParam);
        else if (isAstNode(p) && p.type === "Identifier") nextGen.delete(p.name as string);
      }
      scanScope(fn, nextGen);
    }
  }

  scanScope(root, new Set());
  return violations;
}

function unguardedCacheWriters(sources: ReadonlyMap<string, string>): Map<string, string[]> {
  const hits = new Map<string, string[]>();
  for (const [file, source] of sources) {
    const violations = unguardedCacheWriteViolations(file, source);
    if (violations.length > 0) hits.set(file, violations);
  }
  return hits;
}

describe("query cache writes share one generation per query", () => {
  const sources = new Map(productionSources(WEB_DIR).map((file) => [relative(WEB_DIR, file).split("\\").join("/"), readFileSync(file, "utf8")]));
  const unguarded = unguardedCacheWriters(sources);

  it("every non-legacy setQueryData write advances queryGenerationOf in the same scope", () => {
    const violations = [...unguarded.entries()]
      .filter(([file]) => !LEGACY_UNGUARDED_WRITERS.has(file))
      .flatMap(([, entries]) => entries)
      .sort();
    expect(violations).toEqual([]);
  });

  it("every legacy entry still writes unguarded, so a fixed module leaves the list", () => {
    expect([...LEGACY_UNGUARDED_WRITERS].filter((file) => !unguarded.has(file))).toEqual([]);
  });

  it("flags unguarded setQueryData even when guardedQueryFn or an unrelated queryGenerationOf exists in the same file", () => {
    const sample = new Map([
      ["bad-bare.ts", "export function save(qc) { qc.setQueryData<View>(KEY, view); }"],
      [
        "bad-guarded-read-only.tsx",
        [
          'import { guardedQueryFn } from "./query-client.ts";',
          "export function usePanel(qc) {",
          "  const q = { queryFn: guardedQueryFn(qc, 'env', KEY, fetchEnv) };",
          "  const onSuccess = (v) => { qc.setQueryData(KEY, v); };",
          "  return { q, onSuccess };",
          "}",
        ].join("\n"),
      ],
      [
        "bad-sibling-fn.ts",
        [
          'import { queryGenerationOf } from "./query-client.ts";',
          "export function invalidate(qc) { const s = queryGenerationOf(qc, 'a'); s.gen += 1; }",
          "export function save(qc, v) { qc.setQueryData(KEY, v); }",
        ].join("\n"),
      ],
      [
        "bad-read-gen-only.ts",
        [
          'import { queryGenerationOf } from "./query-client.ts";',
          "export function save(qc, v) { const s = queryGenerationOf(qc, 'a'); console.log(s.gen); qc.setQueryData(KEY, v); }",
        ].join("\n"),
      ],
      [
        "bad-noop-helper.ts",
        [
          'import { queryGenerationOf, type QueryGeneration } from "./query-client.ts";',
          "function noop(_s: QueryGeneration) {}",
          "export function save(qc, v) { noop(queryGenerationOf(qc, 'a')); qc.setQueryData(KEY, v); }",
        ].join("\n"),
      ],
      [
        "bad-fake-query-gen.ts",
        [
          "function queryGenerationOf() { return { gen: 0, latest: 0 }; }",
          "export function save(qc, v) { const s = queryGenerationOf(); s.gen += 1; qc.setQueryData(KEY, v); }",
        ].join("\n"),
      ],
      [
        "bad-computed-and-instantiated.ts",
        [
          'export function a(qc, v) { qc["set" + "QueryData"](KEY, v); }',
          "export function b(qc, v) { const { setQueryData } = qc; setQueryData(KEY, v); }",
          "export function c(qc, v) { ((qc.setQueryData as <T>(...args: unknown[]) => void)<View>)(KEY, v); }",
        ].join("\n"),
      ],
      [
        "good-direct.ts",
        [
          'import { queryGenerationOf } from "./query-client.ts";',
          "export function save(qc, v) { const s = queryGenerationOf(qc, 'a'); s.gen += 1; qc.setQueryData(KEY, v); }",
        ].join("\n"),
      ],
      [
        "good-helper-and-alias.ts",
        [
          'import { queryGenerationOf as getGen, type QueryGeneration } from "./query-client.ts";',
          "function bump(s: QueryGeneration) { const n = Math.max(s.gen, s.latest) + 1; s.gen = n; s.latest = n; }",
          "export function save(qc, v) { bump(getGen(qc, 'a')); qc.setQueryData(KEY, v); }",
        ].join("\n"),
      ],
      [
        "good-enclosing-state.ts",
        [
          'import { queryGenerationOf } from "./query-client.ts";',
          "export function useEdit(qc) {",
          "  const state = queryGenerationOf(qc, 'a');",
          "  return { onSuccess(v) { state.gen++; qc.setQueryData(KEY, v); } };",
          "}",
        ].join("\n"),
      ],
      ["comment.ts", "// qc.setQueryData(KEY, view)\nexport type Writer = { setQueryData: () => void };"],
    ]);
    expect([...unguardedCacheWriters(sample).entries()].sort(([a], [b]) => a.localeCompare(b))).toEqual([
      ["bad-bare.ts", ["bad-bare.ts:1 writes the query cache via setQueryData without advancing queryGenerationOf in the same scope"]],
      [
        "bad-computed-and-instantiated.ts",
        [
          "bad-computed-and-instantiated.ts:1 writes the query cache via setQueryData without advancing queryGenerationOf in the same scope",
          "bad-computed-and-instantiated.ts:2 writes the query cache via setQueryData without advancing queryGenerationOf in the same scope",
          "bad-computed-and-instantiated.ts:3 writes the query cache via setQueryData without advancing queryGenerationOf in the same scope",
        ],
      ],
      [
        "bad-fake-query-gen.ts",
        ["bad-fake-query-gen.ts:2 writes the query cache via setQueryData without advancing queryGenerationOf in the same scope"],
      ],
      [
        "bad-guarded-read-only.tsx",
        ["bad-guarded-read-only.tsx:4 writes the query cache via setQueryData without advancing queryGenerationOf in the same scope"],
      ],
      [
        "bad-noop-helper.ts",
        ["bad-noop-helper.ts:3 writes the query cache via setQueryData without advancing queryGenerationOf in the same scope"],
      ],
      [
        "bad-read-gen-only.ts",
        ["bad-read-gen-only.ts:2 writes the query cache via setQueryData without advancing queryGenerationOf in the same scope"],
      ],
      [
        "bad-sibling-fn.ts",
        ["bad-sibling-fn.ts:3 writes the query cache via setQueryData without advancing queryGenerationOf in the same scope"],
      ],
    ]);
  });

  it("keeps QueryGeneration counters strictly monotonic across all web modules", () => {
    const violations = [...sources.entries()].flatMap(([file, source]) => nonMonotonicGenerationWrites(file, source));
    expect(violations).toEqual([]);
  });

  it("catches decoupled .latest increments and .latest = .gen regressions", () => {
    const colliding = [
      "export function claim(qc) { const state = queryGenerationOf(qc, 'a'); state.latest += 1; return state.latest; }",
      "export function invalidate(qc) { const state = queryGenerationOf(qc, 'a'); state.gen += 1; state.latest = state.gen; }",
    ].join("\n");
    const highWaterMismatch = [
      "export function claim(qc) { const state = queryGenerationOf(qc, 'a'); const next = Math.max(state.gen, state.latest) + 1; state.latest = next; return next; }",
      "export function invalidate(qc) { const state = queryGenerationOf(qc, 'a'); state.gen += 1; state.latest = state.gen; }",
    ].join("\n");
    const coupled = [
      "export function claim(qc) { const state = queryGenerationOf(qc, 'a'); state.gen += 1; state.latest = state.gen; return state.latest; }",
      "export function commit(qc) { const state = queryGenerationOf(qc, 'a'); state.gen += 1; }",
    ].join("\n");
    const highWaterBoth = [
      "function advance(state: QueryGeneration) { const next = Math.max(state.gen, state.latest) + 1; state.gen = next; state.latest = next; }",
      "export function claim(qc) { const state = queryGenerationOf(qc, 'a'); const next = Math.max(state.gen, state.latest) + 1; state.latest = next; return next; }",
      "export function invalidate(qc) { advance(queryGenerationOf(qc, 'a')); }",
    ].join("\n");

    expect(nonMonotonicGenerationWrites("colliding.ts", colliding)).toHaveLength(3);
    expect(nonMonotonicGenerationWrites("mismatch.ts", highWaterMismatch)).toHaveLength(2);
    expect(nonMonotonicGenerationWrites("coupled.ts", coupled)).toEqual([]);
    expect(nonMonotonicGenerationWrites("good.ts", highWaterBoth)).toEqual([]);
  });

  it("keeps account ticket and invalidation watermarks strictly increasing after failures", async () => {
    const qc = new QueryClient();
    const state = queryGenerationOf(qc, "account");
    const t1 = claimAccountTicket(qc);
    await invalidateAccount(qc);
    expect(state.gen).toBeGreaterThan(t1);
    expect(state.latest).toBeGreaterThan(t1);

    const staleView = { state: "signed_out" } as AccountStatusView;
    const freshView = { state: "signed_in" } as AccountStatusView;
    qc.setQueryData(ACCOUNT_QUERY_KEY, freshView);
    commitAccountStatus(qc, t1, staleView);
    expect(qc.getQueryData(ACCOUNT_QUERY_KEY)).toBe(freshView);

    const t2 = claimAccountTicket(qc);
    const t3 = claimAccountTicket(qc);
    const t4 = claimAccountTicket(qc);
    expect([t2, t3, t4]).toEqual([state.gen + 1, state.gen + 2, state.gen + 3]);

    let prev = t4;
    for (let i = 0; i < 3; i++) {
      await invalidateAccount(qc);
      expect(state.gen).toBeGreaterThan(prev);
      expect(state.latest).toBeGreaterThan(prev);
      prev = state.latest;
    }
    commitAccountStatus(qc, t4, staleView);
    expect(qc.getQueryData(ACCOUNT_QUERY_KEY)).toBe(freshView);
  });
});
