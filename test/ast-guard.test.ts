import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { parseSync } from "oxc-parser";
import { describe, expect, it } from "vitest";
import { ALWAYS_RUN_TESTS } from "../scripts/test-related.ts";
import {
  AST_EXPRESSION_WRAPPERS,
  isAstNode,
  memberPropertyName,
  objectPropertyKeyName,
  staticStringValue,
  templateElementText,
  unwrapExpression,
  type AstNode,
} from "./ast-guard.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const SCAN_ROOTS = ["src", "scripts", "test"] as const;
const EXEMPT_FILES = new Set(["test/ast-guard.ts", "test/ast-guard.test.ts"]);

function parseFirstExpr(source: string): AstNode {
  const { program, errors } = parseSync("sample.ts", source);
  if (errors.length > 0) throw new Error(`parse failed: ${errors[0]!.message}`);
  const stmt = program.body[0] as unknown as AstNode;
  if (stmt.type !== "ExpressionStatement") throw new Error(`expected ExpressionStatement, got ${stmt.type}`);
  return stmt.expression as AstNode;
}

function importsOxcParser(program: AstNode): boolean {
  const body = (program.body as unknown[] | undefined) ?? [];
  return body.some(
    (stmt) =>
      isAstNode(stmt) &&
      stmt.type === "ImportDeclaration" &&
      isAstNode(stmt.source) &&
      stmt.source.type === "Literal" &&
      stmt.source.value === "oxc-parser",
  );
}

function wrapperLiteralName(node: unknown): string | null {
  const value = staticStringValue(node);
  return value !== null && AST_EXPRESSION_WRAPPERS.has(value) ? value : null;
}

export function findInlineAstWrapperGuards(sources: ReadonlyMap<string, string>): string[] {
  const violations: string[] = [];

  for (const [file, source] of sources) {
    if (EXEMPT_FILES.has(file)) continue;
    if (!source.includes("oxc-parser")) continue;

    const { program, errors } = parseSync(file, source);
    if (errors.length > 0) throw new Error(`${file} parse failed: ${errors[0]!.message}`);
    const root = program as unknown as AstNode;
    if (!importsOxcParser(root)) continue;

    const hits = new Set<string>();
    const visit = (node: unknown): void => {
      if (Array.isArray(node)) {
        for (const item of node) visit(item);
        return;
      }
      if (!isAstNode(node)) return;

      if (node.type === "ArrayExpression") {
        for (const elem of (node.elements as unknown[] | undefined) ?? []) {
          const name = wrapperLiteralName(elem);
          if (name) hits.add(`${file}: inline AST wrapper "${name}" in array/set; import AST_EXPRESSION_WRAPPERS or unwrapExpression from test/ast-guard.ts`);
        }
      } else if (node.type === "BinaryExpression" && (node.operator === "===" || node.operator === "!==" || node.operator === "==" || node.operator === "!=")) {
        const left = wrapperLiteralName(node.left);
        const right = wrapperLiteralName(node.right);
        const matched = left ?? right;
        if (matched) hits.add(`${file}: inline AST wrapper check "${matched}"; use unwrapExpression or AST_EXPRESSION_WRAPPERS from test/ast-guard.ts`);
      } else if (node.type === "SwitchCase") {
        const matched = wrapperLiteralName(node.test);
        if (matched) hits.add(`${file}: inline AST wrapper case "${matched}"; use unwrapExpression or AST_EXPRESSION_WRAPPERS from test/ast-guard.ts`);
      } else if (node.type === "ObjectExpression") {
        for (const prop of (node.properties as unknown[] | undefined) ?? []) {
          const key = objectPropertyKeyName(prop);
          if (key && AST_EXPRESSION_WRAPPERS.has(key)) {
            hits.add(`${file}: inline AST wrapper key "${key}"; import AST_EXPRESSION_WRAPPERS from test/ast-guard.ts`);
          }
        }
      } else if (node.type === "CallExpression") {
        const method = memberPropertyName(node.callee);
        const firstArg = ((node.arguments as unknown[] | undefined) ?? [])[0];
        if ((method === "add" || method === "has" || method === "set") && firstArg !== undefined) {
          const matched = wrapperLiteralName(firstArg);
          if (matched) hits.add(`${file}: inline AST wrapper "${matched}" in .${method}(); import AST_EXPRESSION_WRAPPERS from test/ast-guard.ts`);
        }
      }

      for (const [key, value] of Object.entries(node)) {
        if (key === "type" || key === "start" || key === "end") continue;
        visit(value);
      }
    };

    visit(root);
    violations.push(...[...hits].sort());
  }

  return violations.sort();
}

function collectRepoTsSources(): Map<string, string> {
  const sources = new Map<string, string>();
  const walkDir = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules") continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walkDir(full);
      } else if (/\.tsx?$/u.test(entry.name)) {
        const rel = relative(REPO_ROOT, full).split("\\").join("/");
        sources.set(rel, readFileSync(full, "utf8"));
      }
    }
  };
  for (const root of SCAN_ROOTS) walkDir(join(REPO_ROOT, root));
  return sources;
}

describe("ast-guard helpers", () => {
  it("unwraps all transparent TypeScript and chain expression wrappers", () => {
    const samples = [
      "(foo)",
      "foo!",
      "foo as unknown",
      "foo satisfies unknown",
      "<unknown>foo",
      "(foo as <T>() => T)<string>",
      "obj?.prop",
      "((obj?.prop as unknown)! satisfies unknown)",
    ];
    for (const sample of samples) {
      const unwrapped = unwrapExpression(parseFirstExpr(sample));
      expect(unwrapped, sample).toBeDefined();
      expect(AST_EXPRESSION_WRAPPERS.has(unwrapped!.type), sample).toBe(false);
    }
  });

  it("extracts template element text, static strings, member properties, and object keys", () => {
    const tpl = parseFirstExpr("`#!/bin/sh\\necho ${x}`");
    const firstQuasi = (tpl.quasis as unknown[])[0];
    expect(templateElementText(firstQuasi)).toBe("#!/bin/sh\necho ");

    expect(staticStringValue(parseFirstExpr('("a" as const) + `b${"c"}`'))).toBe("abc");
    expect(staticStringValue(parseFirstExpr("`a${dyn}`"))).toBeNull();

    expect(memberPropertyName(parseFirstExpr("Date.now"))).toBe("now");
    expect(memberPropertyName(parseFirstExpr("Date?.now"))).toBe("now");
    expect(memberPropertyName(parseFirstExpr('Date["now" as const]'))).toBe("now");
    expect(memberPropertyName(parseFirstExpr('Date["no" + "w"]'))).toBe("now");
    expect(memberPropertyName(parseFirstExpr("Date[key]"))).toBeNull();

    const obj = unwrapExpression(parseFirstExpr('({ a: 1, "b": 2, ["c" as const]: 3, [`d`]: 4, [dyn]: 5 })'))!;
    const keys = (obj.properties as unknown[]).map((prop) => objectPropertyKeyName(prop));
    expect(keys).toEqual(["a", "b", "c", "d", null]);
  });

  it("rejects inline AST wrapper sets, equality checks, switch cases, objects, and collection calls in oxc-parser guards", () => {
    const synthetic = new Map<string, string>([
      ["src/good.test.ts", 'import { parseSync } from "oxc-parser"; import { unwrapExpression } from "../test/ast-guard.ts"; it("unwraps TSAsExpression", () => { unwrapExpression(parseSync("a.ts", "x")); });'],
      ["src/non-oxc.test.ts", 'const x = ["TSAsExpression"]; expect(x).toHaveLength(1);'],
      ["src/bad-set.test.ts", 'import { parseSync } from "oxc-parser"; const W = new Set(["ParenthesizedExpression", "TSAsExpression"]); parseSync("a.ts", "");'],
      ["src/bad-cmp.test.ts", 'import { parseSync } from "oxc-parser"; const check = (n: { type: string }) => n.type === "TSAsExpression"; parseSync("a.ts", "");'],
      ["src/bad-switch.test.ts", 'import { parseSync } from "oxc-parser"; function f(t: string) { switch (t) { case "ChainExpression": return true; default: return false; } } parseSync("a.ts", "");'],
      ["src/bad-obj.test.ts", 'import { parseSync } from "oxc-parser"; const W = { TSInstantiationExpression: true }; parseSync("a.ts", "");'],
      ["src/bad-add.test.ts", 'import { parseSync } from "oxc-parser"; const s = new Set<string>(); s.add("TSSatisfiesExpression"); parseSync("a.ts", "");'],
      ["src/bad-has.test.ts", 'import { parseSync } from "oxc-parser"; const isWrapper = (s: ReadonlySet<string>) => s.has("TSTypeAssertion"); parseSync("a.ts", "");'],
      ["src/bad-map-set.test.ts", 'import { parseSync } from "oxc-parser"; const m = new Map<string, boolean>(); m.set("TSAsExpression", true); parseSync("a.ts", "");'],
    ]);
    expect(findInlineAstWrapperGuards(synthetic)).toEqual([
      'src/bad-add.test.ts: inline AST wrapper "TSSatisfiesExpression" in .add(); import AST_EXPRESSION_WRAPPERS from test/ast-guard.ts',
      'src/bad-cmp.test.ts: inline AST wrapper check "TSAsExpression"; use unwrapExpression or AST_EXPRESSION_WRAPPERS from test/ast-guard.ts',
      'src/bad-has.test.ts: inline AST wrapper "TSTypeAssertion" in .has(); import AST_EXPRESSION_WRAPPERS from test/ast-guard.ts',
      'src/bad-map-set.test.ts: inline AST wrapper "TSAsExpression" in .set(); import AST_EXPRESSION_WRAPPERS from test/ast-guard.ts',
      'src/bad-obj.test.ts: inline AST wrapper key "TSInstantiationExpression"; import AST_EXPRESSION_WRAPPERS from test/ast-guard.ts',
      'src/bad-set.test.ts: inline AST wrapper "ParenthesizedExpression" in array/set; import AST_EXPRESSION_WRAPPERS or unwrapExpression from test/ast-guard.ts',
      'src/bad-set.test.ts: inline AST wrapper "TSAsExpression" in array/set; import AST_EXPRESSION_WRAPPERS or unwrapExpression from test/ast-guard.ts',
      'src/bad-switch.test.ts: inline AST wrapper case "ChainExpression"; use unwrapExpression or AST_EXPRESSION_WRAPPERS from test/ast-guard.ts',
    ]);
  });

  it("forbids inline AST wrapper sets, comparisons, and branches across oxc-parser guards in the repo", () => {
    expect(findInlineAstWrapperGuards(collectRepoTsSources())).toEqual([]);
  });

  it("registers test/ast-guard.test.ts in ALWAYS_RUN_TESTS", () => {
    expect(ALWAYS_RUN_TESTS).toContain("test/ast-guard.test.ts");
  });
});
