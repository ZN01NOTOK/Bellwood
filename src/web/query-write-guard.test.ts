import { QueryClient } from "@tanstack/react-query";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { parseSync } from "oxc-parser";
import { describe, expect, it } from "vitest";
import {
  AST_EXPRESSION_WRAPPERS as WRAPPERS,
  isAstNode,
  memberPropertyName,
  objectPropertyKeyName as objectPatternPropKey,
  staticStringValue,
  unwrapExpression as unwrap,
  type AstNode,
} from "../../test/ast-guard.ts";
import type { AccountStatusView } from "../shared/index.ts";
import { QUERY_GENERATIONS_MAX } from "./limits.ts";
import { READ_FAMILIES, readFamilyOf } from "./read-families.ts";
import { ACCOUNT_QUERY_KEY, advanceQueryGenerationsWithPrefix, claimAccountTicket, claimQueryTicket, commitAccountStatus, commitQueryTicket, invalidateAccount, queryClient, queryGenerationOf, resetQueryClient } from "./query-client.ts";

const WEB_DIR = resolve(import.meta.dirname);

// Legacy modules that write the query cache without the shared generation. Counts may only fall; lower or delete an entry when you guard one.
const LEGACY_UNGUARDED_WRITERS: Readonly<Record<string, number>> = {
  "composer-suggest.ts": 3,
  "models.tsx": 1,
  "settings-model.ts": 1,
};

// Raw mutations whose variables and answer hold no shared content: ids, a decision, or this browser's own sign-ins. Everything else goes through useReadMutation.
const CONTENT_FREE_MUTATIONS: Readonly<Record<string, number>> = {
  "components/GraphActions.tsx": 1,
  "components/SandboxApprovalCard.tsx": 1,
  "components/UserBlockerCard.tsx": 1,
  "components/WorkPanel.tsx": 1,
  "components/WorkPanelShell.tsx": 1,
  "settings-model.ts": 3,
};

const CACHE_WRITE_METHODS = new Set(["setQueryData", "setQueriesData"]);
// query-client.ts helpers that advance the generation themselves, so callers need no QueryGeneration argument.
const SHARED_ADVANCERS = new Set(["advanceQueryGeneration", "commitQueryTicket"]);
const ALWAYS_ADVANCES: ReadonlySet<number> = new Set();
const FUNC_TYPES = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"]);

function staticNumericValue(node: unknown): number | null {
  const expr = unwrap(node);
  if (!expr) return null;
  if (expr.type === "Literal" && typeof expr.value === "number") return expr.value;
  if (expr.type === "UnaryExpression" && (expr.operator === "-" || expr.operator === "+")) {
    const inner = staticNumericValue(expr.argument);
    if (inner === null) return null;
    return expr.operator === "-" ? -inner : inner;
  }
  return null;
}

function collectPatternNames(pattern: unknown, out: Set<string>): void {
  const node = isAstNode(pattern) ? pattern : undefined;
  if (!node) return;
  if (node.type === "Identifier") out.add(node.name as string);
  else if (node.type === "AssignmentPattern") collectPatternNames(node.left, out);
  else if (node.type === "RestElement") collectPatternNames(node.argument, out);
  else if (node.type === "TSParameterProperty") collectPatternNames(node.parameter, out);
  else if (node.type === "ObjectPattern") {
    for (const prop of (node.properties as unknown[] | undefined) ?? []) {
      if (isAstNode(prop)) collectPatternNames(prop.type === "RestElement" ? prop.argument : prop.value, out);
    }
  } else if (node.type === "ArrayPattern") {
    for (const elem of (node.elements as unknown[] | undefined) ?? []) collectPatternNames(elem, out);
  }
}

interface QueryGenBindings {
  readonly locals: ReadonlySet<string>;
  readonly namespaces: ReadonlySet<string>;
  readonly typeNames: ReadonlySet<string>;
  readonly typeNamespaces: ReadonlySet<string>;
}

interface NameLookup {
  has(name: string): boolean;
}

const EMPTY_BINDINGS: QueryGenBindings = { locals: new Set(), namespaces: new Set(), typeNames: new Set(), typeNamespaces: new Set() };

function isQueryClientImport(file: string, sourceSpec: string): boolean {
  if (!sourceSpec.startsWith("./") && !sourceSpec.startsWith("../")) return false;
  const clean = sourceSpec.split(/[?#]/, 1)[0]!;
  const target = relative(WEB_DIR, resolve(WEB_DIR, dirname(file), clean)).split("\\").join("/");
  return /^query-client(?:\.[cm]?[jt]s)?$/u.test(target);
}

function collectQueryGenBindings(file: string, program: AstNode, allowAmbient = false): QueryGenBindings {
  const locals = new Set<string>(allowAmbient || file === "query-client.ts" ? ["queryGenerationOf"] : []);
  const namespaces = new Set<string>();
  const typeNames = new Set<string>(allowAmbient || file === "query-client.ts" ? ["QueryGeneration"] : []);
  const typeNamespaces = new Set<string>();
  for (const stmt of (program.body as AstNode[] | undefined) ?? []) {
    if (stmt.type !== "ImportDeclaration") continue;
    const sourceSpec = isAstNode(stmt.source) && typeof stmt.source.value === "string" ? stmt.source.value : "";
    if (!isQueryClientImport(file, sourceSpec)) continue;
    for (const spec of (stmt.specifiers as AstNode[] | undefined) ?? []) {
      if (spec.type === "ImportNamespaceSpecifier") {
        const local = isAstNode(spec.local) ? (spec.local.name as string | undefined) : undefined;
        if (local) {
          typeNamespaces.add(local);
          if (stmt.importKind !== "type") namespaces.add(local);
        }
        continue;
      }
      if (spec.type !== "ImportSpecifier") continue;
      const imported = isAstNode(spec.imported) ? ((spec.imported.name ?? spec.imported.value) as string | undefined) : undefined;
      const local = isAstNode(spec.local) ? (spec.local.name as string | undefined) : undefined;
      if (imported === "QueryGeneration" && local) typeNames.add(local);
      if (stmt.importKind !== "type" && spec.importKind !== "type" && imported === "queryGenerationOf" && local) locals.add(local);
    }
  }
  return { locals, namespaces, typeNames, typeNamespaces };
}

function collectSharedAdvancers(file: string, program: AstNode): Map<string, ReadonlySet<number>> {
  const advancers = new Map<string, ReadonlySet<number>>(file === "query-client.ts" ? [...SHARED_ADVANCERS].map((name) => [name, ALWAYS_ADVANCES]) : []);
  for (const stmt of (program.body as AstNode[] | undefined) ?? []) {
    if (stmt.type !== "ImportDeclaration" || stmt.importKind === "type") continue;
    const sourceSpec = isAstNode(stmt.source) && typeof stmt.source.value === "string" ? stmt.source.value : "";
    if (!isQueryClientImport(file, sourceSpec)) continue;
    for (const spec of (stmt.specifiers as AstNode[] | undefined) ?? []) {
      if (spec.type !== "ImportSpecifier" || spec.importKind === "type") continue;
      const imported = isAstNode(spec.imported) ? ((spec.imported.name ?? spec.imported.value) as string | undefined) : undefined;
      const local = isAstNode(spec.local) ? (spec.local.name as string | undefined) : undefined;
      if (imported !== undefined && local !== undefined && SHARED_ADVANCERS.has(imported)) advancers.set(local, ALWAYS_ADVANCES);
    }
  }
  return advancers;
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

function isQueryGenParam(param: unknown, bindings: QueryGenBindings): string | null {
  const node = isAstNode(param) ? param : undefined;
  if (node?.type !== "Identifier") return null;
  const ann = (node.typeAnnotation as AstNode | undefined)?.typeAnnotation as AstNode | undefined;
  const typeName = ann?.type === "TSTypeReference" ? (ann.typeName as AstNode | undefined) : undefined;
  if (typeName?.type === "Identifier" && bindings.typeNames.has(typeName.name as string)) return node.name as string;
  if (
    typeName?.type === "TSQualifiedName" &&
    isAstNode(typeName.left) &&
    typeName.left.type === "Identifier" &&
    bindings.typeNamespaces.has(typeName.left.name as string) &&
    isAstNode(typeName.right) &&
    typeName.right.type === "Identifier" &&
    typeName.right.name === "QueryGeneration"
  ) {
    return node.name as string;
  }
  return null;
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

interface GenWriteOptions {
  readonly allowDirectCall: boolean;
  readonly nonAdvancingLocals?: ReadonlySet<string>;
}

function isGenPropertyRead(node: unknown, genNames: NameLookup, bindings: QueryGenBindings, allowDirectCall: boolean): boolean {
  const expr = unwrap(node);
  if (expr?.type !== "MemberExpression" || memberPropertyName(expr) !== "gen") return false;
  const obj = unwrap(expr.object);
  return (obj?.type === "Identifier" && genNames.has(obj.name as string)) || (allowDirectCall && isQueryGenCall(obj, bindings));
}

function isAdvancingGenRhs(rhsNode: unknown, genNames: NameLookup, bindings: QueryGenBindings, options: GenWriteOptions): boolean {
  const rhs = unwrap(rhsNode);
  if (!rhs) return false;
  if (staticNumericValue(rhs) !== null) return false;
  if (rhs.type === "UnaryExpression") return false;
  if (isGenPropertyRead(rhs, genNames, bindings, options.allowDirectCall)) return false;
  if (rhs.type === "Identifier" && options.nonAdvancingLocals?.has(rhs.name as string)) return false;
  if (rhs.type === "BinaryExpression") {
    if (rhs.operator === "-") return false;
    if (rhs.operator === "+") {
      const leftNum = staticNumericValue(rhs.left);
      const rightNum = staticNumericValue(rhs.right);
      if ((leftNum !== null && leftNum <= 0) || (rightNum !== null && rightNum <= 0)) return false;
    }
  }
  return true;
}

function genWriteTarget(node: AstNode, genNames: NameLookup, bindings: QueryGenBindings, options: GenWriteOptions): AstNode | null {
  if (node.type !== "UpdateExpression" && node.type !== "AssignmentExpression") return null;
  const target = unwrap(node.type === "UpdateExpression" ? node.argument : node.left);
  if (target?.type !== "MemberExpression" || memberPropertyName(target) !== "gen") return null;
  const obj = unwrap(target.object);
  if (!obj) return null;
  const validObj = (obj.type === "Identifier" && genNames.has(obj.name as string)) || (options.allowDirectCall && isQueryGenCall(obj, bindings));
  if (!validObj) return null;
  if (node.type === "UpdateExpression") return node.operator === "++" ? obj : null;
  if (node.operator === "+=") {
    const delta = staticNumericValue(node.right);
    return delta === null || delta > 0 ? obj : null;
  }
  if (node.operator === "=") {
    return isAdvancingGenRhs(node.right, genNames, bindings, options) ? obj : null;
  }
  return null;
}

function paramIdentifierName(raw: unknown): string | null {
  const param = isAstNode(raw) && raw.type === "TSParameterProperty" ? raw.parameter : raw;
  const p = isAstNode(param) && param.type === "AssignmentPattern" ? param.left : param;
  return isAstNode(p) && p.type === "Identifier" ? (p.name as string) : null;
}

function mutatedGenParamIndices(fn: AstNode): ReadonlySet<number> {
  const initialParams = new Map<string, number>();
  const params = (fn.params as unknown[] | undefined) ?? [];
  for (let i = 0; i < params.length; i++) {
    const name = paramIdentifierName(params[i]);
    if (name) initialParams.set(name, i);
  }
  if (initialParams.size === 0) return new Set();

  const mutated = new Set<number>();
  const visit = (node: unknown, active: Map<string, number>, nonAdvancing: Set<string>): void => {
    if (Array.isArray(node)) {
      for (const item of node) visit(item, active, nonAdvancing);
      return;
    }
    if (!isAstNode(node)) return;
    if (node.type.startsWith("TS") && !WRAPPERS.has(node.type)) return;
    if ((FUNC_TYPES.has(node.type) && node !== fn) || node.type === "ClassBody") return;
    if (node.type === "BlockStatement") {
      visit(node.body, new Map(active), new Set(nonAdvancing));
      return;
    }

    if (node.type === "VariableDeclarator" && isAstNode(node.id)) {
      if (node.id.type === "Identifier") {
        const name = node.id.name as string;
        const init = unwrap(node.init);
        if (init?.type === "Identifier" && active.has(init.name as string)) {
          active.set(name, active.get(init.name as string)!);
          nonAdvancing.delete(name);
        } else {
          active.delete(name);
          if (
            node.init !== null &&
            node.init !== undefined &&
            !isAdvancingGenRhs(node.init, active, EMPTY_BINDINGS, { allowDirectCall: false, nonAdvancingLocals: nonAdvancing })
          ) {
            nonAdvancing.add(name);
          } else {
            nonAdvancing.delete(name);
          }
        }
      } else {
        const shadowed = new Set<string>();
        collectPatternNames(node.id, shadowed);
        for (const name of shadowed) {
          active.delete(name);
          nonAdvancing.delete(name);
        }
      }
    }

    if (node.type === "AssignmentExpression" && isAstNode(node.left) && node.left.type === "Identifier") {
      const name = node.left.name as string;
      if (node.operator === "=") {
        const rhs = unwrap(node.right);
        if (rhs?.type === "Identifier" && active.has(rhs.name as string)) {
          active.set(name, active.get(rhs.name as string)!);
          nonAdvancing.delete(name);
        } else {
          active.delete(name);
          if (!isAdvancingGenRhs(node.right, active, EMPTY_BINDINGS, { allowDirectCall: false, nonAdvancingLocals: nonAdvancing })) {
            nonAdvancing.add(name);
          } else {
            nonAdvancing.delete(name);
          }
        }
      } else if (node.operator === "+=") {
        const delta = staticNumericValue(node.right);
        if (delta === null || delta > 0) nonAdvancing.delete(name);
      }
    }

    const targetObj = genWriteTarget(node, active, EMPTY_BINDINGS, { allowDirectCall: false, nonAdvancingLocals: nonAdvancing });
    if (targetObj?.type === "Identifier") {
      const idx = active.get(targetObj.name as string);
      if (idx !== undefined) mutated.add(idx);
    }

    for (const [key, value] of Object.entries(node)) {
      if (key === "type" || key === "start" || key === "end") continue;
      visit(value, active, nonAdvancing);
    }
  };
  visit(fn.body, initialParams, new Set());
  return mutated;
}

function collectGenAdvancerHelpers(program: AstNode): Map<string, ReadonlySet<number>> {
  const helpers = new Map<string, ReadonlySet<number>>();
  const inspect = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) inspect(item);
      return;
    }
    if (!isAstNode(node)) return;
    if (node.type === "FunctionDeclaration" && isAstNode(node.id) && node.id.type === "Identifier") {
      const indices = mutatedGenParamIndices(node);
      if (indices.size > 0) helpers.set(node.id.name as string, indices);
    } else if (node.type === "VariableDeclarator" && isAstNode(node.id) && node.id.type === "Identifier") {
      const init = unwrap(node.init);
      if (init && FUNC_TYPES.has(init.type)) {
        const indices = mutatedGenParamIndices(init);
        if (indices.size > 0) helpers.set(node.id.name as string, indices);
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

function trackDeclaratorBindings(
  decl: AstNode,
  genNames: Set<string>,
  queryGenFns: Set<string>,
  queryGenNamespaces: Set<string>,
  genAdvancers?: Map<string, ReadonlySet<number>>,
): { boundGen: boolean; identifierName: string | null } {
  const bindings: QueryGenBindings = {
    locals: queryGenFns,
    namespaces: queryGenNamespaces,
    typeNames: EMPTY_BINDINGS.typeNames,
    typeNamespaces: EMPTY_BINDINGS.typeNamespaces,
  };
  if (!isAstNode(decl.id)) return { boundGen: false, identifierName: null };
  if (decl.id.type === "Identifier") {
    const name = decl.id.name as string;
    const init = unwrap(decl.init);
    const isDirectGenCall = isQueryGenCall(init, bindings);
    const isFnAlias =
      (init?.type === "Identifier" && queryGenFns.has(init.name as string)) ||
      (init?.type === "MemberExpression" &&
        memberPropertyName(init) === "queryGenerationOf" &&
        unwrap(init.object)?.type === "Identifier" &&
        queryGenNamespaces.has(unwrap(init.object)!.name as string));
    const isNamespaceAlias = init?.type === "Identifier" && queryGenNamespaces.has(init.name as string);

    genNames.delete(name);
    queryGenFns.delete(name);
    queryGenNamespaces.delete(name);
    genAdvancers?.delete(name);

    if (isDirectGenCall) genNames.add(name);
    else if (isFnAlias) queryGenFns.add(name);
    else if (isNamespaceAlias) queryGenNamespaces.add(name);
    else if (genAdvancers && init && FUNC_TYPES.has(init.type)) {
      const indices = mutatedGenParamIndices(init);
      if (indices.size > 0) genAdvancers.set(name, indices);
    }
    return { boundGen: isDirectGenCall, identifierName: name };
  }

  const shadowed = new Set<string>();
  collectPatternNames(decl.id, shadowed);
  const init = unwrap(decl.init);
  const fromNamespace = init?.type === "Identifier" && queryGenNamespaces.has(init.name as string);
  for (const name of shadowed) {
    genNames.delete(name);
    queryGenFns.delete(name);
    queryGenNamespaces.delete(name);
    genAdvancers?.delete(name);
  }
  if (decl.id.type === "ObjectPattern" && fromNamespace) {
    for (const prop of (decl.id.properties as AstNode[] | undefined) ?? []) {
      if (objectPatternPropKey(prop) !== "queryGenerationOf") continue;
      const val = isAstNode(prop.value) && prop.value.type === "AssignmentPattern" ? prop.value.left : prop.value;
      if (isAstNode(val) && val.type === "Identifier") queryGenFns.add(val.name as string);
    }
  }
  return { boundGen: false, identifierName: null };
}

function lineOf(source: string, offset: number): number {
  return source.slice(0, offset).split("\n").length;
}

function nonMonotonicGenerationWrites(file: string, source: string): string[] {
  if (!source.includes("queryGenerationOf")) return [];
  const { program, errors } = parseSync(file, source);
  if (errors.length > 0) throw new Error(`${file} does not parse: ${errors[0]!.message}`);
  const initialBindings = collectQueryGenBindings(file, program as unknown as AstNode, true);

  const directLatestIncrements: number[] = [];
  const unsafeWithDecoupledLatest: { line: number; detail: string }[] = [];
  let hasDecoupledLatestWrite = false;

  function scanScope(
    node: unknown,
    inheritedGen: ReadonlySet<string>,
    inheritedFns: ReadonlySet<string>,
    inheritedNamespaces: ReadonlySet<string>,
  ): void {
    const genNames = new Set(inheritedGen);
    const queryGenFns = new Set(inheritedFns);
    const queryGenNamespaces = new Set(inheritedNamespaces);
    const genSnapshotLocals = new Set<string>();
    let writesGen = false;
    let writesLatest = false;

    function visit(current: unknown): void {
      if (Array.isArray(current)) return current.forEach(visit);
      if (!isAstNode(current)) return;

      if (FUNC_TYPES.has(current.type) && current !== node) {
        const nextGen = new Set(genNames);
        const nextFns = new Set(queryGenFns);
        const nextNamespaces = new Set(queryGenNamespaces);
        for (const raw of (current.params as unknown[] | undefined) ?? []) {
          const param = isAstNode(raw) && raw.type === "TSParameterProperty" ? raw.parameter : raw;
          const p = isAstNode(param) && param.type === "AssignmentPattern" ? param.left : param;
          const bound = new Set<string>();
          collectPatternNames(p, bound);
          for (const name of bound) {
            nextGen.delete(name);
            nextFns.delete(name);
            nextNamespaces.delete(name);
          }
          const genParam = isQueryGenParam(p, initialBindings);
          if (genParam) nextGen.add(genParam);
        }
        scanScope(current, nextGen, nextFns, nextNamespaces);
        return;
      }

      if (current.type === "VariableDeclarator") {
        const { boundGen, identifierName } = trackDeclaratorBindings(current, genNames, queryGenFns, queryGenNamespaces);
        if (identifierName !== null) {
          if (boundGen) {
            genSnapshotLocals.delete(identifierName);
          } else {
            const read = memberProp(current.init, genNames);
            if (read?.prop === "gen") genSnapshotLocals.add(identifierName);
            else genSnapshotLocals.delete(identifierName);
          }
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

  scanScope(program as unknown as AstNode, new Set(), initialBindings.locals, initialBindings.namespaces);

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
  genAdvancers: ReadonlyMap<string, ReadonlySet<number>>,
): boolean {
  const callee = unwrap(call.callee);
  if (callee?.type !== "Identifier") return false;
  const paramIndices = genAdvancers.get(callee.name as string);
  if (!paramIndices) return false;
  if (paramIndices === ALWAYS_ADVANCES) return true;
  const args = (call.arguments as AstNode[] | undefined) ?? [];
  for (const idx of paramIndices) {
    if (idx >= args.length) continue;
    if (args.slice(0, idx + 1).some((arg) => isAstNode(arg) && arg.type === "SpreadElement")) continue;
    const expr = unwrap(args[idx]);
    if ((expr?.type === "Identifier" && genNames.has(expr.name as string)) || isQueryGenCall(expr, bindings)) {
      return true;
    }
  }
  return false;
}

interface CacheWriteHit {
  readonly line: number;
  readonly method: string;
  readonly start: number;
}

interface ScopeBindings {
  readonly genNames: ReadonlySet<string>;
  readonly queryGenFns: ReadonlySet<string>;
  readonly queryGenNamespaces: ReadonlySet<string>;
  readonly genAdvancers: ReadonlyMap<string, ReadonlySet<number>>;
}

function unguardedCacheWriteViolations(file: string, source: string): string[] {
  const { program, errors } = parseSync(file, source);
  if (errors.length > 0) throw new Error(`${file} does not parse: ${errors[0]!.message}`);
  const root = program as unknown as AstNode;
  const initialBindings = collectQueryGenBindings(file, root);
  const initialAdvancers = new Map([...collectGenAdvancerHelpers(root), ...collectSharedAdvancers(file, root)]);
  const violations: string[] = [];

  function scanScope(scopeNode: AstNode, inherited: ScopeBindings): void {
    const genNames = new Set(inherited.genNames);
    const queryGenFns = new Set(inherited.queryGenFns);
    const queryGenNamespaces = new Set(inherited.queryGenNamespaces);
    const genAdvancers = new Map(inherited.genAdvancers);
    const nonAdvancingLocals = new Set<string>();
    const scopeBindings: QueryGenBindings = {
      locals: queryGenFns,
      namespaces: queryGenNamespaces,
      typeNames: initialBindings.typeNames,
      typeNamespaces: initialBindings.typeNamespaces,
    };
    const nestedFunctions: AstNode[] = [];
    const writeHits: CacheWriteHit[] = [];
    let advancesGen = false;

    const visit = (current: unknown, parentCallee = false): void => {
      if (Array.isArray(current)) {
        for (const item of current) visit(item);
        return;
      }
      if (!isAstNode(current)) return;
      if (current.type === "TSParameterProperty") {
        visit(current.parameter);
        return;
      }
      if (current.type.startsWith("TS") && !WRAPPERS.has(current.type)) return;
      if (FUNC_TYPES.has(current.type) && current !== scopeNode) {
        if (current.type === "FunctionDeclaration" && isAstNode(current.id) && current.id.type === "Identifier") {
          const name = current.id.name as string;
          genNames.delete(name);
          if (!(scopeNode === root && file === "query-client.ts" && name === "queryGenerationOf")) {
            queryGenFns.delete(name);
          }
          queryGenNamespaces.delete(name);
          const indices = mutatedGenParamIndices(current);
          if (indices.size > 0) genAdvancers.set(name, indices);
          else if (!(scopeNode === root && file === "query-client.ts" && SHARED_ADVANCERS.has(name))) genAdvancers.delete(name);
        }
        nestedFunctions.push(current);
        return;
      }

      if (current.type === "VariableDeclarator") {
        const { boundGen, identifierName } = trackDeclaratorBindings(current, genNames, queryGenFns, queryGenNamespaces, genAdvancers);
        if (identifierName !== null) {
          if (
            !boundGen &&
            current.init !== null &&
            current.init !== undefined &&
            !isAdvancingGenRhs(current.init, genNames, scopeBindings, { allowDirectCall: true, nonAdvancingLocals })
          ) {
            nonAdvancingLocals.add(identifierName);
          } else {
            nonAdvancingLocals.delete(identifierName);
          }
        }
      }

      if (current.type === "AssignmentExpression" && isAstNode(current.left) && current.left.type === "Identifier") {
        const name = current.left.name as string;
        if (current.operator === "=") {
          if (!isAdvancingGenRhs(current.right, genNames, scopeBindings, { allowDirectCall: true, nonAdvancingLocals })) {
            nonAdvancingLocals.add(name);
          } else {
            nonAdvancingLocals.delete(name);
          }
        } else if (current.operator === "+=") {
          const delta = staticNumericValue(current.right);
          if (delta === null || delta > 0) nonAdvancingLocals.delete(name);
        }
      }

      if (genWriteTarget(current, genNames, scopeBindings, { allowDirectCall: true, nonAdvancingLocals }) !== null) {
        advancesGen = true;
      }
      if (current.type === "CallExpression") {
        if (isGenAdvancerCall(current, genNames, scopeBindings, genAdvancers)) advancesGen = true;
        const callee = unwrap(current.callee);
        const method = callee?.type === "MemberExpression" ? memberPropertyName(callee) : null;
        if (callee?.type === "MemberExpression" && method !== null && CACHE_WRITE_METHODS.has(method)) {
          writeHits.push({ line: lineOf(source, current.start), method, start: current.start });
          visit(callee.object);
          visit(current.arguments);
          return;
        }
      }

      if (!parentCallee && current.type === "MemberExpression") {
        const method = memberPropertyName(current);
        if (method !== null && CACHE_WRITE_METHODS.has(method)) {
          writeHits.push({ line: lineOf(source, current.start), method, start: current.start });
        }
      }

      if (current.type === "ObjectPattern") {
        for (const prop of (current.properties as AstNode[] | undefined) ?? []) {
          const key = objectPatternPropKey(prop);
          if (key !== null && CACHE_WRITE_METHODS.has(key)) {
            writeHits.push({ line: lineOf(source, prop.start), method: key, start: prop.start });
          }
        }
      }

      for (const [key, value] of Object.entries(current)) {
        if (key === "type" || key === "start" || key === "end" || key === "typeAnnotation" || key === "typeParameters" || key === "returnType") continue;
        visit(value, current.type === "CallExpression" && key === "callee");
      }
    };

    if (scopeNode === root) {
      visit(root.body);
    } else {
      visit(scopeNode.params);
      visit(scopeNode.body);
    }

    if (writeHits.length > 0 && !advancesGen) {
      for (const hit of [...writeHits].sort((a, b) => a.start - b.start)) {
        violations.push(`${file}:${hit.line} writes the query cache via ${hit.method} without advancing queryGenerationOf in the same scope`);
      }
    }

    for (const fn of nestedFunctions) {
      const nextGen = new Set(genNames);
      const nextFns = new Set(queryGenFns);
      const nextNamespaces = new Set(queryGenNamespaces);
      const nextAdvancers = new Map(genAdvancers);
      for (const raw of (fn.params as unknown[] | undefined) ?? []) {
        const param = isAstNode(raw) && raw.type === "TSParameterProperty" ? raw.parameter : raw;
        const left = isAstNode(param) && param.type === "AssignmentPattern" ? param.left : param;
        const defaultVal = isAstNode(param) && param.type === "AssignmentPattern" ? param.right : undefined;
        const boundNames = new Set<string>();
        collectPatternNames(left, boundNames);
        for (const name of boundNames) {
          nextGen.delete(name);
          nextFns.delete(name);
          nextNamespaces.delete(name);
          nextAdvancers.delete(name);
        }
        const genParam = isQueryGenParam(left, scopeBindings);
        if (genParam) {
          nextGen.add(genParam);
        } else if (isAstNode(left) && left.type === "Identifier" && defaultVal && isQueryGenCall(defaultVal, scopeBindings)) {
          nextGen.add(left.name as string);
        }
      }
      scanScope(fn, {
        genNames: nextGen,
        queryGenFns: nextFns,
        queryGenNamespaces: nextNamespaces,
        genAdvancers: nextAdvancers,
      });
    }
  }

  scanScope(root, {
    genNames: new Set(),
    queryGenFns: initialBindings.locals,
    queryGenNamespaces: initialBindings.namespaces,
    genAdvancers: initialAdvancers,
  });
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

function checkUnguardedCacheWriters(
  hits: ReadonlyMap<string, readonly string[]>,
  baseline: Readonly<Record<string, number>>,
): string[] {
  const problems: string[] = [];
  for (const file of [...hits.keys()].sort()) {
    const entries = hits.get(file)!;
    const allowed = baseline[file] ?? 0;
    if (entries.length > allowed) {
      if (allowed === 0) {
        problems.push(...entries);
      } else {
        problems.push(`${file} has ${entries.length} unguarded query cache write(s), ${allowed} allowed (${entries.join("; ")})`);
      }
    } else if (entries.length < allowed) {
      problems.push(`${file} now has ${entries.length} unguarded query cache write(s); lower its LEGACY_UNGUARDED_WRITERS entry from ${allowed} to ${entries.length}.`);
    }
  }
  for (const file of Object.keys(baseline).sort()) {
    const allowed = baseline[file]!;
    if (!hits.has(file)) {
      problems.push(`${file} has no unguarded query cache writes left; delete its LEGACY_UNGUARDED_WRITERS entry (was ${allowed}).`);
    }
  }
  return problems;
}

/** First parts of the array literals a file uses as query or mutation keys, wherever they are built. */
function keyFamiliesOf(file: string, source: string): Set<string> {
  const families = new Set<string>();
  const visit = (value: unknown, isKey: boolean): void => {
    if (Array.isArray(value)) return value.forEach((item) => visit(item, isKey));
    if (!isAstNode(value)) return;
    if (isKey && value.type === "ArrayExpression") {
      const family = staticStringValue((value.elements as unknown[])[0]);
      if (family !== null) families.add(family);
      return;
    }
    let inKey = isKey;
    if (value.type === "VariableDeclarator") inKey = isAstNode(value.id) && value.id.type === "Identifier" && /(?:^key|Key|_KEY)$/u.test(value.id.name as string);
    if (value.type === "Property") inKey = /^(?:queryKey|mutationKey|reads)$/u.test(objectPatternPropKey(value) ?? "");
    for (const [name, child] of Object.entries(value)) if (name !== "type" && name !== "typeAnnotation") visit(child, inKey);
  };
  visit(parseSync(file, source).program, false);
  return families;
}

/** Mutations that name no owner, so a refusal could neither drop their variables nor stop their answer. */
function ownerlessMutationsIn(file: string, source: string): number {
  let count = 0;
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) return value.forEach(visit);
    if (!isAstNode(value)) return;
    const callee = value.type === "CallExpression" ? unwrap(value.callee) : undefined;
    if (callee?.type === "Identifier" && callee.name === "useMutation") {
      const options = unwrap((value.arguments as unknown[])[0]);
      const named = options?.type === "ObjectExpression" && (options.properties as unknown[]).some((prop) => isAstNode(prop) && objectPatternPropKey(prop) === "mutationKey");
      if (!named) count += 1;
    }
    for (const [name, child] of Object.entries(value)) if (name !== "type") visit(child);
  };
  visit(parseSync(file, source).program);
  return count;
}

describe("every query and mutation says whose content it holds", () => {
  const sources = productionSources(WEB_DIR).map((file) => [relative(WEB_DIR, file).split("\\").join("/"), readFileSync(file, "utf8")] as const);

  it("registers each key family in READ_FAMILIES and keeps no unused one", () => {
    const used = new Set(sources.flatMap(([file, source]) => [...keyFamiliesOf(file, source)]));
    expect([...used].filter((family) => readFamilyOf([family]) === null), "add these to src/web/read-families.ts, or revoked content stays readable").toEqual([]);
    expect(Object.keys(READ_FAMILIES).filter((family) => !used.has(family)), "delete these from src/web/read-families.ts").toEqual([]);
  });

  it("finds keys in constants, factories, memos and inline options, and ignores other arrays", () => {
    const source = `
      export const A_KEY = ["a"] as const;
      const bKey = (device: string) => ["b", device] as const;
      function C() {
        const queryKey = useMemo(() => ["c", pm] as const, [pm]);
        useQuery({ queryKey: ["d", id], queryFn: () => ["not-a-key"] });
        useMutation({ mutationKey: ["e"] });
        useReadMutation({ reads: () => ["h", id], send });
        for (const pane of ["list", "panel"]) use(pane);
        return { queryKey: [...bKey("x"), "f"], tabs: ["g"] };
      }`;
    expect([...keyFamiliesOf("x.tsx", source)].sort()).toEqual(["a", "b", "c", "d", "e", "h"]);
  });

  it("sends every write that carries shared content through useReadMutation", () => {
    const found = sources.map(([file, source]) => [file, ownerlessMutationsIn(file, source)] as const).filter(([file, count]) => count > 0 && file !== "read-mutation.ts");
    expect(Object.fromEntries(found), "use useReadMutation, or lower the count when one is gone").toEqual(CONTENT_FREE_MUTATIONS);
  });

  it("counts mutations without an owner", () => {
    const source = `
      useMutation({ mutationFn: save }, qc);
      useMutation<A, B>(options, qc);
      useMutation({ mutationKey: KEY, mutationFn: save }, qc);
      useReadMutation({ reads: () => KEY, send }, qc);`;
    expect(ownerlessMutationsIn("x.tsx", source)).toBe(2);
  });
});

describe("query cache writes share one generation per query", () => {
  const sources = new Map(productionSources(WEB_DIR).map((file) => [relative(WEB_DIR, file).split("\\").join("/"), readFileSync(file, "utf8")]));
  const unguarded = unguardedCacheWriters(sources);

  it("every non-legacy query cache write advances queryGenerationOf and legacy files match their exact baseline counts", () => {
    expect(checkUnguardedCacheWriters(unguarded, LEGACY_UNGUARDED_WRITERS)).toEqual([]);
  });

  it("ratchets legacy baseline counts down and catches any new unguarded write inside a baseline file", () => {
    const baseSettings = sources.get("settings-model.ts")!;
    const withExtraWrite = `${baseSettings}\nexport function extraWrite(qc: QueryClient, v: unknown) { qc.setQueryData(["x"], v); }\n`;
    const grown = checkUnguardedCacheWriters(
      unguardedCacheWriters(new Map([["settings-model.ts", withExtraWrite]])),
      { "settings-model.ts": LEGACY_UNGUARDED_WRITERS["settings-model.ts"]! },
    );
    expect(grown).toHaveLength(1);
    expect(grown[0]).toMatch(/^settings-model\.ts has 2 unguarded query cache write\(s\), 1 allowed/u);

    const hit = ["a.ts:1 writes the query cache via setQueryData without advancing queryGenerationOf in the same scope"];
    expect(checkUnguardedCacheWriters(new Map([["a.ts", hit]]), { "a.ts": 1 })).toEqual([]);
    expect(checkUnguardedCacheWriters(new Map([["a.ts", [...hit, ...hit]]]), { "a.ts": 1 })[0]).toMatch(/2 unguarded query cache write\(s\), 1 allowed/u);
    expect(checkUnguardedCacheWriters(new Map([["new.ts", hit]]), { "a.ts": 1 })).toEqual([
      ...hit,
      "a.ts has no unguarded query cache writes left; delete its LEGACY_UNGUARDED_WRITERS entry (was 1).",
    ]);
    expect(checkUnguardedCacheWriters(new Map([["a.ts", hit]]), { "a.ts": 2 })).toEqual([
      "a.ts now has 1 unguarded query cache write(s); lower its LEGACY_UNGUARDED_WRITERS entry from 2 to 1.",
    ]);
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
      [
        "good-shared-ticket.ts",
        [
          'import { claimQueryTicket, commitQueryTicket as commit } from "./query-client.ts";',
          "export async function save(qc, send) { const t = claimQueryTicket(qc, 'a'); const v = await send(); if (commit(qc, 'a', t)) qc.setQueryData(KEY, v); }",
        ].join("\n"),
      ],
      [
        "bad-claim-only.ts",
        [
          'import { claimQueryTicket } from "./query-client.ts";',
          "export async function save(qc, send) { claimQueryTicket(qc, 'a'); qc.setQueryData(KEY, await send()); }",
        ].join("\n"),
      ],
      [
        "bad-shadowed-advancer.ts",
        [
          'import { advanceQueryGeneration } from "./query-client.ts";',
          "export function save(qc, v, advanceQueryGeneration) { advanceQueryGeneration(qc, 'a'); qc.setQueryData(KEY, v); }",
          'export function other(qc, v) { const { advanceQueryGeneration } = { advanceQueryGeneration() {} }; advanceQueryGeneration(); qc.setQueryData(KEY, v); }',
        ].join("\n"),
      ],
      [
        "bad-type-only-advancer.ts",
        [
          'import type { commitQueryTicket } from "./query-client.ts";',
          "export function save(qc, v) { commitQueryTicket(qc, 'a', 1); qc.setQueryData(KEY, v); }",
        ].join("\n"),
      ],
      ["comment.ts", "// qc.setQueryData(KEY, view)\nexport type Writer = { setQueryData: () => void };"],
    ]);
    expect([...unguardedCacheWriters(sample).entries()].sort(([a], [b]) => a.localeCompare(b))).toEqual([
      ["bad-bare.ts", ["bad-bare.ts:1 writes the query cache via setQueryData without advancing queryGenerationOf in the same scope"]],
      ["bad-claim-only.ts", ["bad-claim-only.ts:2 writes the query cache via setQueryData without advancing queryGenerationOf in the same scope"]],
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
        "bad-shadowed-advancer.ts",
        [
          "bad-shadowed-advancer.ts:2 writes the query cache via setQueryData without advancing queryGenerationOf in the same scope",
          "bad-shadowed-advancer.ts:3 writes the query cache via setQueryData without advancing queryGenerationOf in the same scope",
        ],
      ],
      [
        "bad-sibling-fn.ts",
        ["bad-sibling-fn.ts:3 writes the query cache via setQueryData without advancing queryGenerationOf in the same scope"],
      ],
      [
        "bad-type-only-advancer.ts",
        ["bad-type-only-advancer.ts:2 writes the query cache via setQueryData without advancing queryGenerationOf in the same scope"],
      ],
    ]);
  });

  it("catches parameter destructuring/defaults, non-sync or non-incrementing gen writes, setQueriesData, and fake relative imports while allowing namespace destructuring", () => {
    const sample = new Map([
      [
        "bad-params.ts",
        [
          "export function a({ setQueryData }: QueryClient, v: unknown) { setQueryData(KEY, v); }",
          "export const b = ({ setQueryData: write }: QueryClient, v: unknown) => { write(KEY, v); };",
          "export const c = function ({ nested: { setQueryData: write } }: { nested: QueryClient }, v: unknown) { write(KEY, v); };",
          "export function d(qc: QueryClient, write = qc.setQueryData.bind(qc), v?: unknown) { write(KEY, v); }",
          "export function e(qc: QueryClient, _ = qc.setQueryData(KEY, null)) { return _; }",
          "export const obj = { save({ setQueryData }: QueryClient, v: unknown) { setQueryData(KEY, v); } };",
          "export class Box { save({ setQueryData }: QueryClient, v: unknown) { setQueryData(KEY, v); } constructor(public write = qc.setQueryData.bind(qc)) {} }",
          "export function f(qc: QueryClient, v: unknown, cb = () => qc.setQueryData(KEY, v)) { const s = queryGenerationOf(qc, 'a'); s.gen += 1; return cb; }",
        ].join("\n"),
      ],
      [
        "bad-helper-bypass.ts",
        [
          'import { queryGenerationOf, type QueryGeneration } from "./query-client.ts";',
          "function deferred(s: QueryGeneration) { return () => { s.gen += 1; }; }",
          "function unrelated(_s: QueryGeneration, otherQc: QueryClient) { queryGenerationOf(otherQc, 'other').gen += 1; }",
          "function wrongParam(_a: QueryGeneration, b: { gen: number }) { b.gen += 1; }",
          "export function f1(qc: QueryClient, v: unknown) { deferred(queryGenerationOf(qc, 'a')); qc.setQueryData(KEY, v); }",
          "export function f2(qc: QueryClient, otherQc: QueryClient, v: unknown) { unrelated(queryGenerationOf(qc, 'a'), otherQc); qc.setQueryData(KEY, v); }",
          "export function f3(qc: QueryClient, v: unknown) { wrongParam(queryGenerationOf(qc, 'a'), { gen: 0 }); qc.setQueryData(KEY, v); }",
        ].join("\n"),
      ],
      [
        "bad-gen-direction.ts",
        [
          'import { queryGenerationOf } from "./query-client.ts";',
          "export function a(qc: QueryClient, v: unknown) { const s = queryGenerationOf(qc, 'a'); s.gen--; qc.setQueryData(KEY, v); }",
          "export function b(qc: QueryClient, v: unknown) { const s = queryGenerationOf(qc, 'a'); --s.gen; qc.setQueryData(KEY, v); }",
          "export function c(qc: QueryClient, v: unknown) { const s = queryGenerationOf(qc, 'a'); s.gen -= 1; qc.setQueryData(KEY, v); }",
          "export function d(qc: QueryClient, v: unknown) { const s = queryGenerationOf(qc, 'a'); s.gen = s.gen; qc.setQueryData(KEY, v); }",
          "export function e(qc: QueryClient, v: unknown) { const s = queryGenerationOf(qc, 'a'); s.gen += 0; qc.setQueryData(KEY, v); }",
          "export function f(qc: QueryClient, v: unknown) { const s = queryGenerationOf(qc, 'a'); s.gen = s.gen - 1; qc.setQueryData(KEY, v); }",
          "export function g(qc: QueryClient, v: unknown) { const s = queryGenerationOf(qc, 'a'); const prev = s.gen; s.gen = prev; qc.setQueryData(KEY, v); }",
        ].join("\n"),
      ],
      [
        "bad-set-queries-data.ts",
        [
          "export function a(qc: QueryClient, v: unknown) { qc.setQueriesData({ queryKey: KEY }, v); }",
          "export function b(qc: QueryClient, v: unknown) { qc?.setQueriesData({ queryKey: KEY }, v); }",
          'export function c(qc: QueryClient, v: unknown) { qc["set" + "QueriesData"]({ queryKey: KEY }, v); }',
          "export function d(qc: QueryClient, v: unknown) { const { setQueriesData } = qc; setQueriesData({ queryKey: KEY }, v); }",
          "export function e({ setQueriesData: write }: QueryClient, v: unknown) { write({ queryKey: KEY }, v); }",
          "export function f(qc: QueryClient, write = qc.setQueriesData.bind(qc)) { write({ queryKey: KEY }, null); }",
        ].join("\n"),
      ],
      [
        "bad-fake-spec.ts",
        [
          'import { queryGenerationOf } from "./fake/query-client.ts";',
          "export function save(qc: QueryClient, v: unknown) { const s = queryGenerationOf(qc, 'a'); s.gen += 1; qc.setQueryData(KEY, v); }",
        ].join("\n"),
      ],
      [
        "components/bad-subdir-spec.tsx",
        [
          'import { queryGenerationOf } from "./query-client.ts";',
          "export function save(qc: QueryClient, v: unknown) { const s = queryGenerationOf(qc, 'a'); s.gen += 1; qc.setQueryData(KEY, v); }",
        ].join("\n"),
      ],
      [
        "components/good-subdir-spec.tsx",
        [
          'import { queryGenerationOf } from "../query-client.ts";',
          "export function save(qc: QueryClient, v: unknown) { const s = queryGenerationOf(qc, 'a'); s.gen += 1; qc.setQueriesData({ queryKey: KEY }, v); }",
        ].join("\n"),
      ],
      [
        "bad-fake-type.ts",
        [
          "type QueryGeneration = { gen: number };",
          "export function save(qc: QueryClient, s: QueryGeneration, v: unknown) { s.gen += 1; qc.setQueryData(KEY, v); }",
        ].join("\n"),
      ],
      [
        "good-type-import.ts",
        [
          'import type { QueryGeneration as QG } from "./query-client.ts";',
          'import type * as qcTypes from "./query-client.ts";',
          "export function saveA(qc: QueryClient, s: QG, v: unknown) { s.gen += 1; qc.setQueryData(KEY, v); }",
          "export function saveB(qc: QueryClient, s: qcTypes.QueryGeneration, v: unknown) { s.gen += 1; qc.setQueryData(KEY, v); }",
        ].join("\n"),
      ],
      [
        "good-namespace-and-writes.ts",
        [
          'import * as qcMod from "./query-client.ts";',
          "const { queryGenerationOf } = qcMod;",
          "const { queryGenerationOf: getGen } = qcMod;",
          "const bumpAlias = (s: QueryGeneration) => { const ref = s; ref.gen += 1; };",
          "export function a(qc: QueryClient, v: unknown) { const s = queryGenerationOf(qc, 'a'); ++s.gen; qc.setQueryData(KEY, v); }",
          "export function b(qc: QueryClient, v: unknown) { const s = getGen(qc, 'a'); s.gen = s.gen + 1; qc.setQueryData(KEY, v); }",
          "export function c(qc: QueryClient, v: unknown, nextGen: number) { const s = qcMod.queryGenerationOf(qc, 'a'); s.gen = nextGen; qc.setQueriesData({ queryKey: KEY }, v); }",
          "export function d(qc: QueryClient, v: unknown) { bumpAlias(queryGenerationOf(qc, 'a')); qc.setQueryData(KEY, v); }",
        ].join("\n"),
      ],
    ]);

    expect([...unguardedCacheWriters(sample).entries()].sort(([a], [b]) => a.localeCompare(b))).toEqual([
      [
        "bad-fake-spec.ts",
        ["bad-fake-spec.ts:2 writes the query cache via setQueryData without advancing queryGenerationOf in the same scope"],
      ],
      [
        "bad-fake-type.ts",
        ["bad-fake-type.ts:2 writes the query cache via setQueryData without advancing queryGenerationOf in the same scope"],
      ],
      [
        "bad-gen-direction.ts",
        [
          "bad-gen-direction.ts:2 writes the query cache via setQueryData without advancing queryGenerationOf in the same scope",
          "bad-gen-direction.ts:3 writes the query cache via setQueryData without advancing queryGenerationOf in the same scope",
          "bad-gen-direction.ts:4 writes the query cache via setQueryData without advancing queryGenerationOf in the same scope",
          "bad-gen-direction.ts:5 writes the query cache via setQueryData without advancing queryGenerationOf in the same scope",
          "bad-gen-direction.ts:6 writes the query cache via setQueryData without advancing queryGenerationOf in the same scope",
          "bad-gen-direction.ts:7 writes the query cache via setQueryData without advancing queryGenerationOf in the same scope",
          "bad-gen-direction.ts:8 writes the query cache via setQueryData without advancing queryGenerationOf in the same scope",
        ],
      ],
      [
        "bad-helper-bypass.ts",
        [
          "bad-helper-bypass.ts:5 writes the query cache via setQueryData without advancing queryGenerationOf in the same scope",
          "bad-helper-bypass.ts:6 writes the query cache via setQueryData without advancing queryGenerationOf in the same scope",
          "bad-helper-bypass.ts:7 writes the query cache via setQueryData without advancing queryGenerationOf in the same scope",
        ],
      ],
      [
        "bad-params.ts",
        [
          "bad-params.ts:1 writes the query cache via setQueryData without advancing queryGenerationOf in the same scope",
          "bad-params.ts:2 writes the query cache via setQueryData without advancing queryGenerationOf in the same scope",
          "bad-params.ts:3 writes the query cache via setQueryData without advancing queryGenerationOf in the same scope",
          "bad-params.ts:4 writes the query cache via setQueryData without advancing queryGenerationOf in the same scope",
          "bad-params.ts:5 writes the query cache via setQueryData without advancing queryGenerationOf in the same scope",
          "bad-params.ts:6 writes the query cache via setQueryData without advancing queryGenerationOf in the same scope",
          "bad-params.ts:7 writes the query cache via setQueryData without advancing queryGenerationOf in the same scope",
          "bad-params.ts:7 writes the query cache via setQueryData without advancing queryGenerationOf in the same scope",
          "bad-params.ts:8 writes the query cache via setQueryData without advancing queryGenerationOf in the same scope",
        ],
      ],
      [
        "bad-set-queries-data.ts",
        [
          "bad-set-queries-data.ts:1 writes the query cache via setQueriesData without advancing queryGenerationOf in the same scope",
          "bad-set-queries-data.ts:2 writes the query cache via setQueriesData without advancing queryGenerationOf in the same scope",
          "bad-set-queries-data.ts:3 writes the query cache via setQueriesData without advancing queryGenerationOf in the same scope",
          "bad-set-queries-data.ts:4 writes the query cache via setQueriesData without advancing queryGenerationOf in the same scope",
          "bad-set-queries-data.ts:5 writes the query cache via setQueriesData without advancing queryGenerationOf in the same scope",
          "bad-set-queries-data.ts:6 writes the query cache via setQueriesData without advancing queryGenerationOf in the same scope",
        ],
      ],
      [
        "components/bad-subdir-spec.tsx",
        ["components/bad-subdir-spec.tsx:2 writes the query cache via setQueryData without advancing queryGenerationOf in the same scope"],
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

  it("advances every registered generation matching a prefix, bounds the table, and clears it on reset", () => {
    const qc = new QueryClient();
    const tLocal = claimQueryTicket(qc, "feishu:");
    const tRemote = claimQueryTicket(qc, "feishu:tokyo");
    const tOther = claimQueryTicket(qc, "account");

    advanceQueryGenerationsWithPrefix(qc, "feishu:");
    expect(commitQueryTicket(qc, "feishu:", tLocal)).toBe(false);
    expect(commitQueryTicket(qc, "feishu:tokyo", tRemote)).toBe(false);
    expect(commitQueryTicket(qc, "account", tOther)).toBe(true);

    const oldestTicket = claimQueryTicket(qc, "evict:0");
    for (let i = 1; i <= QUERY_GENERATIONS_MAX; i++) queryGenerationOf(qc, `evict:${i}`);
    // Once evicted, a ticket from the dropped entry fails closed instead of committing.
    expect(commitQueryTicket(qc, "evict:0", oldestTicket)).toBe(false);

    const singletonTicket = claimQueryTicket(queryClient, "feishu:singleton");
    resetQueryClient();
    expect(commitQueryTicket(queryClient, "feishu:singleton", singletonTicket)).toBe(false);
  });
});
