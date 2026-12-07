import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { parseSync } from "oxc-parser";
import { describe, expect, it } from "vitest";
import { AST_EXPRESSION_WRAPPERS, isAstNode, memberPropertyName, objectPropertyKeyName, unwrapExpression, type AstNode } from "../test/ast-guard.ts";

const SCAN_ROOTS = ["src", "scripts", "test"];
const TEST_FILE = /\.test\.tsx?$/;
const TS_FILE = /\.tsx?$/;
const FS_RM_SPECIFIERS = new Set(["node:fs", "fs", "node:fs/promises", "fs/promises"]);
const FS_RM_NAMES = new Set(["rmSync", "rm"]);

/** Elapsed-time assertions that predate this guard. A count may only fall; lower the entry when you remove one. */
const BASELINE: Readonly<Record<string, number>> = {
  "src/daemon/agent-api/server.test.ts": 4,
  "src/daemon/driver/background-tasks.test.ts": 1,
  "src/daemon/driver/driver.test.ts": 3,
  "src/daemon/driver/model-catalog.test.ts": 3,
  "src/daemon/driver/process.test.ts": 1,
  "src/daemon/driver/write-scope.test.ts": 2,
  "src/daemon/feishu/service.test.ts": 1,
  "src/daemon/git/git.test.ts": 1,
  "src/daemon/ledger/handover.test.ts": 3,
  "src/daemon/ledger/snapshot-size.test.ts": 1,
  "src/daemon/peers/proxy-upload.test.ts": 1,
  "src/daemon/router/dispatcher.test.ts": 1,
  "src/daemon/sent-files.test.ts": 1,
  "src/daemon/setup/setup.test.ts": 3,
  "src/daemon/store/delivery-receipt.test.ts": 1,
  "src/daemon/workspace-files.test.ts": 1,
  "src/vendors/agy/handover.test.ts": 1,
  "src/web/components/BrowserSessions.test.tsx": 1,
  "test/e2e/account-mesh.test.ts": 2,
  "test/e2e/daemon.test.ts": 1,
  "test/e2e/m2.test.ts": 2,
  "test/e2e/setup.test.ts": 1,
  "test/windows/job-process-tree.test.ts": 1,
};

type Hit = { line: number; text: string };

function isClockRead(node: unknown): boolean {
  const call = unwrapExpression(node);
  if (call?.type !== "CallExpression" || (call.arguments as unknown[]).length > 0) return false;
  const callee = unwrapExpression(call.callee);
  if (callee?.type !== "MemberExpression") return false;
  const object = unwrapExpression(callee.object);
  return object?.type === "Identifier" && ["Date", "performance"].includes(object.name as string) && memberPropertyName(callee) === "now";
}

function isElapsed(node: unknown): boolean {
  const expr = unwrapExpression(node);
  return expr?.type === "BinaryExpression" && expr.operator === "-" && isClockRead(expr.left);
}

function walk(node: unknown, visit: (node: AstNode) => void): void {
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) walk(node[i], visit);
    return;
  }
  if (!isAstNode(node)) return;
  if (node.type.startsWith("TS") && !AST_EXPRESSION_WRAPPERS.has(node.type)) return;
  visit(node);
  for (const key in node) {
    if (key === "type" || key === "start" || key === "end") continue;
    const value = node[key];
    if (typeof value === "object" && value !== null) walk(value, visit);
  }
}

function elapsedNames(program: AstNode): Set<string> {
  const names = new Set<string>();
  walk(program, (node) => {
    if (node.type === "VariableDeclarator" && (node.id as AstNode).type === "Identifier" && isElapsed(node.init)) names.add((node.id as AstNode).name as string);
    if (node.type === "AssignmentExpression" && (node.left as AstNode).type === "Identifier" && isElapsed(node.right)) names.add((node.left as AstNode).name as string);
  });
  return names;
}

/** `expect(...)` calls whose subject is `Date.now()` or `performance.now()` minus a start time, directly or through a local. */
function findElapsedAssertions(fileName: string, source: string): Hit[] {
  const { program, errors } = parseSync(fileName, source);
  if (errors.length > 0) throw new Error(`${fileName} does not parse: ${errors[0]!.message}`);
  const names = elapsedNames(program as unknown as AstNode);
  const hits: Hit[] = [];
  walk(program, (node) => {
    if (node.type !== "CallExpression") return;
    const callee = unwrapExpression(node.callee);
    if (callee?.type !== "Identifier" || callee.name !== "expect") return;
    const subject = unwrapExpression((node.arguments as unknown[])[0]);
    const viaLocal = subject?.type === "Identifier" && names.has(subject.name as string);
    if (!viaLocal && !isElapsed(subject)) return;
    hits.push({ line: source.slice(0, node.start).split("\n").length, text: source.slice(node.start, node.end) });
  });
  return hits;
}

function checkElapsedAssertions(counts: Readonly<Record<string, Hit[]>>, baseline: Readonly<Record<string, number>>): string[] {
  const problems: string[] = [];
  for (const [file, hits] of Object.entries(counts)) {
    const allowed = baseline[file] ?? 0;
    if (hits.length > allowed) {
      const where = hits.map((h) => `${file}:${h.line} ${h.text}`).join("; ");
      problems.push(`${file} asserts a wall-clock duration ${hits.length} time(s), ${allowed} allowed (${where}). Assert the observable cause of slowness, such as zero dials or zero spawned processes, or advance fake timers.`);
    } else if (hits.length < allowed) {
      problems.push(`${file} now has ${hits.length} wall-clock duration assertion(s); lower its BASELINE entry from ${allowed} to ${hits.length}.`);
    }
  }
  for (const [file, allowed] of Object.entries(baseline)) {
    if (!(file in counts)) problems.push(`${file} has no wall-clock duration assertions left; delete its BASELINE entry (was ${allowed}).`);
  }
  return problems;
}

function collectFilesByPattern(dir: string, pattern: RegExp): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === "node_modules") return [];
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return collectFilesByPattern(full, pattern);
    return pattern.test(entry.name) ? [full] : [];
  });
}

function collectTestFiles(dir: string): string[] {
  return collectFilesByPattern(dir, TEST_FILE);
}

function collectTsFiles(dir: string): string[] {
  return collectFilesByPattern(dir, TS_FILE);
}

function isStaticZero(rawNode: unknown): boolean {
  const val = unwrapExpression(rawNode);
  if (!val) return false;
  if (val.type === "Literal") return val.value === 0;
  if (val.type === "UnaryExpression" && (val.operator === "+" || val.operator === "-")) {
    const inner = unwrapExpression(val.argument);
    return inner?.type === "Literal" && inner.value === 0;
  }
  return false;
}

const GLOBAL_OBJ_NAMES = new Set(["globalThis", "global", "window", "self"]);
const OBJECT_WRAPPER_METHODS = new Set(["assign", "freeze", "seal"]);
const ASSIGN_OPS = new Set(["=", "||=", "&&=", "??="]);

function isObjectGlobal(rawNode: unknown): boolean {
  const expr = unwrapExpression(rawNode);
  if (!expr) return false;
  if (expr.type === "Identifier") return expr.name === "Object";
  if (expr.type === "MemberExpression" && memberPropertyName(expr) === "Object") {
    const obj = unwrapExpression(expr.object);
    return obj?.type === "Identifier" && GLOBAL_OBJ_NAMES.has(obj.name as string);
  }
  return false;
}

function collectRmBindings(program: AstNode): {
  rmAliases: Set<string>;
  localObjects: Map<string, AstNode[]>;
  disallowedOptVars: Set<string>;
} {
  const rmAliases = new Set<string>(FS_RM_NAMES);
  const fsNamespaces = new Set<string>();
  const localObjects = new Map<string, AstNode[]>();
  const disallowedOptVars = new Set<string>();
  const body = (program.body as AstNode[] | undefined) ?? [];

  for (const stmt of body) {
    if (stmt.type !== "ImportDeclaration" || stmt.importKind === "type") continue;
    const spec = (stmt.source as { value?: string } | undefined)?.value;
    if (!spec || !FS_RM_SPECIFIERS.has(spec)) continue;
    for (const item of (stmt.specifiers as AstNode[] | undefined) ?? []) {
      if ((item.type === "ImportNamespaceSpecifier" || item.type === "ImportDefaultSpecifier") && isAstNode(item.local)) {
        fsNamespaces.add(item.local.name as string);
      } else if (item.type === "ImportSpecifier" && item.importKind !== "type" && isAstNode(item.imported) && isAstNode(item.local)) {
        const imported = (item.imported.name ?? item.imported.value) as string | undefined;
        if (imported === "default" || imported === "promises") fsNamespaces.add(item.local.name as string);
        else if (imported && FS_RM_NAMES.has(imported)) rmAliases.add(item.local.name as string);
      }
    }
  }

  const isFsNsExpr = (rawNode: unknown): boolean => {
    const expr = unwrapExpression(rawNode);
    if (!expr) return false;
    if (expr.type === "Identifier") return fsNamespaces.has(expr.name as string);
    if (expr.type === "MemberExpression") {
      const prop = memberPropertyName(expr);
      return (prop === "promises" || prop === "default") && isFsNsExpr(expr.object);
    }
    return false;
  };

  const recordFsNsPattern = (pattern: AstNode): void => {
    for (const prop of (pattern.properties as AstNode[] | undefined) ?? []) {
      if (prop.type !== "Property") continue;
      const key = objectPropertyKeyName(prop);
      const val = isAstNode(prop.value) ? prop.value : undefined;
      const target = val?.type === "AssignmentPattern" ? (val.left as AstNode | undefined) : val;
      if (!target) continue;
      if (key && FS_RM_NAMES.has(key) && target.type === "Identifier") {
        rmAliases.add(target.name as string);
      } else if (key === "promises" || key === "default") {
        if (target.type === "Identifier") fsNamespaces.add(target.name as string);
        else if (target.type === "ObjectPattern") recordFsNsPattern(target);
      }
    }
  };

  const pushLocalExpr = (name: string, expr: AstNode): void => {
    const list = localObjects.get(name) ?? [];
    list.push(expr);
    localObjects.set(name, list);
  };

  const recordBinding = (id: unknown, initNode: unknown, recordLocals: boolean): void => {
    const init = unwrapExpression(initNode);
    if (!isAstNode(id) || !init) return;
    if (id.type === "Identifier") {
      const local = id.name as string;
      if (recordLocals) pushLocalExpr(local, init);
      if (init.type === "Identifier" && rmAliases.has(init.name as string)) {
        rmAliases.add(local);
      } else if (isFsNsExpr(init)) {
        fsNamespaces.add(local);
      } else if (init.type === "MemberExpression") {
        const prop = memberPropertyName(init);
        if (prop && FS_RM_NAMES.has(prop) && isFsNsExpr(init.object)) rmAliases.add(local);
      }
    } else if (id.type === "ObjectPattern" && isFsNsExpr(init)) {
      recordFsNsPattern(id);
    }
  };

  const scanPass = (recordLocals: boolean): void => {
    walk(program, (node) => {
      if (node.type === "VariableDeclarator") {
        recordBinding(node.id, node.init, recordLocals);
      } else if (node.type === "AssignmentExpression" && ASSIGN_OPS.has(node.operator as string)) {
        recordBinding(node.left, node.right, recordLocals);
        if (recordLocals) {
          const left = unwrapExpression(node.left);
          if (left?.type === "MemberExpression" && memberPropertyName(left) === "maxRetries" && !isStaticZero(node.right)) {
            const target = unwrapExpression(left.object);
            if (target?.type === "Identifier") disallowedOptVars.add(target.name as string);
          }
        }
      } else if (node.type === "AssignmentPattern") {
        recordBinding(node.left, node.right, recordLocals);
      } else if (recordLocals && node.type === "CallExpression") {
        const callee = unwrapExpression(node.callee);
        if (callee?.type === "MemberExpression" && isObjectGlobal(callee.object) && memberPropertyName(callee) === "assign") {
          const args = (node.arguments as unknown[] | undefined) ?? [];
          const target = unwrapExpression(args[0]);
          if (target?.type === "Identifier") {
            for (let i = 1; i < args.length; i++) {
              const rawArg = args[i];
              const arg = unwrapExpression(isAstNode(rawArg) && rawArg.type === "SpreadElement" ? rawArg.argument : rawArg);
              if (arg) pushLocalExpr(target.name as string, arg);
            }
          }
        }
      }
    });
  };

  scanPass(true);
  for (let pass = 0; pass < 5; pass++) {
    const before = rmAliases.size + fsNamespaces.size;
    scanPass(false);
    if (rmAliases.size + fsNamespaces.size === before) break;
  }

  return { rmAliases, localObjects, disallowedOptVars };
}

function hasDisallowedMaxRetries(
  rawNode: unknown,
  localObjects: ReadonlyMap<string, AstNode[]>,
  disallowedOptVars: ReadonlySet<string>,
  visited: Set<AstNode>,
): boolean {
  const expr = unwrapExpression(rawNode);
  if (!expr || visited.has(expr)) return false;
  visited.add(expr);
  if (expr.type === "ConditionalExpression") {
    return hasDisallowedMaxRetries(expr.consequent, localObjects, disallowedOptVars, visited)
      || hasDisallowedMaxRetries(expr.alternate, localObjects, disallowedOptVars, visited);
  }
  if (expr.type === "LogicalExpression") {
    return hasDisallowedMaxRetries(expr.left, localObjects, disallowedOptVars, visited)
      || hasDisallowedMaxRetries(expr.right, localObjects, disallowedOptVars, visited);
  }
  if (expr.type === "Identifier") {
    if (disallowedOptVars.has(expr.name as string)) return true;
    const defs = localObjects.get(expr.name as string);
    if (!defs) return false;
    return defs.some((def) => hasDisallowedMaxRetries(def, localObjects, disallowedOptVars, visited));
  }
  if (expr.type === "CallExpression") {
    const callee = unwrapExpression(expr.callee);
    if (callee?.type === "MemberExpression" && isObjectGlobal(callee.object) && OBJECT_WRAPPER_METHODS.has(memberPropertyName(callee) ?? "")) {
      const args = (expr.arguments as unknown[] | undefined) ?? [];
      return args.some((arg) => {
        const target = isAstNode(arg) && arg.type === "SpreadElement" ? arg.argument : arg;
        return hasDisallowedMaxRetries(target, localObjects, disallowedOptVars, visited);
      });
    }
    return false;
  }
  if (expr.type !== "ObjectExpression") return false;
  for (const prop of (expr.properties as AstNode[] | undefined) ?? []) {
    if (prop.type === "SpreadElement") {
      if (hasDisallowedMaxRetries(prop.argument, localObjects, disallowedOptVars, visited)) return true;
      continue;
    }
    if (objectPropertyKeyName(prop) === "maxRetries" && !isStaticZero(prop.value)) {
      return true;
    }
  }
  return false;
}

function findRmMaxRetriesViolations(fileName: string, source: string): Hit[] {
  const { program, errors } = parseSync(fileName, source);
  if (errors.length > 0) throw new Error(`${fileName} does not parse: ${errors[0]!.message}`);
  const root = program as unknown as AstNode;
  const { rmAliases, localObjects, disallowedOptVars } = collectRmBindings(root);
  const hits: Hit[] = [];

  walk(root, (node) => {
    if (node.type !== "CallExpression") return;
    const callee = unwrapExpression(node.callee);
    const isRmCall =
      (callee?.type === "Identifier" && rmAliases.has(callee.name as string))
      || (callee?.type === "MemberExpression" && FS_RM_NAMES.has(memberPropertyName(callee) ?? ""));
    if (!isRmCall) return;
    const opts = ((node.arguments as unknown[] | undefined) ?? [])[1];
    if (opts !== undefined && hasDisallowedMaxRetries(opts, localObjects, disallowedOptVars, new Set())) {
      hits.push({ line: source.slice(0, node.start).split("\n").length, text: source.slice(node.start, node.end) });
    }
  });
  return hits;
}

describe("wall-clock guard", () => {
  it("lets no test assert a new wall-clock duration", () => {
    const counts: Record<string, Hit[]> = {};
    for (const root of SCAN_ROOTS) {
      for (const full of collectTestFiles(resolve(root))) {
        const file = relative(process.cwd(), full).split("\\").join("/");
        const hits = findElapsedAssertions(file, readFileSync(full, "utf8"));
        if (hits.length > 0) counts[file] = hits;
      }
    }
    expect(checkElapsedAssertions(counts, BASELINE)).toEqual([]);
  });

  it("finds elapsed time asserted directly, through a local, or wrapped in TS instantiation or chain expressions", () => {
    const source = [
      "const started = Date.now();",
      "expect(Date.now() - started).toBeLessThan(400);",
      "const t0 = performance.now();",
      "const elapsedMs = (performance.now() - t0) as number;",
      "expect(elapsedMs).toBeLessThan(100);",
      "expect<number>(((Date.now as <T>() => number)<void>)() - started).toBeLessThan(50);",
      "expect(Date.now?.() - started).toBeLessThan(50);",
      "expect(Date?.now() - started).toBeLessThan(50);",
      'expect(Date["now"]() - started).toBeLessThan(50);',
      'expect(performance["no" + "w"]() - started).toBeLessThan(50);',
    ].join("\n");
    expect(findElapsedAssertions("a.test.ts", source).map((h) => h.line)).toEqual([2, 5, 6, 7, 8, 9, 10]);
  });

  it("ignores elapsed time that is only logged and clock reads that are not durations", () => {
    const source = [
      "const started = Date.now();",
      "console.log(Date.now() - started);",
      "expect(Date.now()).toBeGreaterThan(0);",
      "expect(deadline - Date.now()).toBeGreaterThan(0);",
      "expect(medianMs(21, () => run())).toBeLessThan(10);",
    ].join("\n");
    expect(findElapsedAssertions("a.test.ts", source)).toEqual([]);
  });

  it("ratchets the baseline down and never up", () => {
    const hit: Hit = { line: 1, text: "expect(Date.now() - s)" };
    expect(checkElapsedAssertions({ "a.test.ts": [hit] }, { "a.test.ts": 1 })).toEqual([]);
    expect(checkElapsedAssertions({ "a.test.ts": [hit, hit] }, { "a.test.ts": 1 })[0]).toMatch(/2 time\(s\), 1 allowed/u);
    expect(checkElapsedAssertions({ "a.test.ts": [hit] }, { "a.test.ts": 2 })).toEqual(["a.test.ts now has 1 wall-clock duration assertion(s); lower its BASELINE entry from 2 to 1."]);
    expect(checkElapsedAssertions({}, { "a.test.ts": 1 })).toEqual(["a.test.ts has no wall-clock duration assertions left; delete its BASELINE entry (was 1)."]);
  });

  it("forbids non-zero or dynamic maxRetries on rmSync, rm, and promises.rm across src, scripts, and test", () => {
    const violations: string[] = [];
    for (const root of SCAN_ROOTS) {
      for (const full of collectTsFiles(resolve(root))) {
        const file = relative(process.cwd(), full).split("\\").join("/");
        for (const hit of findRmMaxRetriesViolations(file, readFileSync(full, "utf8"))) {
          violations.push(`${file}:${hit.line}: ${hit.text}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it("catches non-zero or dynamic maxRetries on rmSync/rm across aliases, namespaces, spreads, computed keys, and TS wrappers while allowing zero or unrelated objects", () => {
    const ok = [
      'import { rmSync } from "node:fs";',
      'import { rm } from "node:fs/promises";',
      "rmSync(dir, { recursive: true, force: true });",
      "await rm(dir, { recursive: true, maxRetries: 0 });",
      "rmSync(dir, { maxRetries: -0 });",
      "const retryCfg = { maxRetries: 10 };",
      "otherHelper(dir, retryCfg);",
    ].join("\n");
    expect(findRmMaxRetriesViolations("ok.ts", ok)).toEqual([]);

    const bad = [
      'import { rmSync, rmSync as del } from "node:fs";',
      'import * as fs from "node:fs";',
      'import { rm as remove } from "node:fs/promises";',
      "rmSync(dir, { recursive: true, maxRetries: 3 });",
      "del(dir, { force: true, maxRetries: 1 });",
      "await fs.promises.rm(dir, { maxRetries: retries });",
      'await fs?.promises?.["rm"](dir, { ["max" + "Retries"]: 2 });',
      'const { rmSync: wipe } = fs;',
      '((wipe as <T>(...a: unknown[]) => T)<void>)(dir, ({ maxRetries } as { maxRetries: number }));',
      "const opts = { recursive: true, maxRetries: 4 };",
      "rmSync(dir, opts);",
      "const spreadOpts = { maxRetries: 2 };",
      "fs.rmSync(dir, { recursive: true, ...spreadOpts });",
      "await remove(dir, { maxRetries: retries ?? 0 });",
      "rmSync(dir, cond ? { maxRetries: 2 } : { force: true });",
      "const condOpts = cond ? { maxRetries: 2 } : { force: true };",
      "rmSync(dir, condOpts);",
      "const chainedOpts = condOpts;",
      "rmSync(dir, chainedOpts);",
      "const logicOpts = maybeOpts || { maxRetries: 2 };",
      "rmSync(dir, logicOpts);",
      "function withDefault(d: string, o = { maxRetries: 2 }) { rmSync(d, o); }",
      "const frozenOpts = Object.freeze({ maxRetries: 2 });",
      "rmSync(dir, frozenOpts);",
      "rmSync(dir, Object.assign({ force: true }, { maxRetries: 2 }));",
      "const mutatedOpts = { force: true };",
      "Object.assign(mutatedOpts, { maxRetries: 2 });",
      "rmSync(dir, mutatedOpts);",
      "const { promises: { rm: nestedRm } } = fs;",
      "await nestedRm(dir, { maxRetries: 2 });",
      "const { default: { promises: { rm: defNestedRm } } } = fs;",
      "await defNestedRm(dir, { maxRetries: 2 });",
      "const defRmSync = fs.default.rmSync;",
      "defRmSync(dir, { maxRetries: 2 });",
      "const propOpts: { force: boolean; maxRetries?: number } = { force: true };",
      "propOpts.maxRetries = 2;",
      "rmSync(dir, propOpts);",
    ].join("\n");
    expect(findRmMaxRetriesViolations("bad.ts", bad).map((h) => h.line)).toEqual([
      4, 5, 6, 7, 9, 11, 13, 14, 15, 17, 19, 21, 22, 24, 25, 28, 30, 32, 34, 37,
    ]);
  });
});
