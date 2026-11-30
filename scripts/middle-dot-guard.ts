import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { extname, join } from "node:path";
import { parseSync, Visitor } from "oxc-parser";

export type MiddleDotSurface = "source" | "svg" | "doc";

export interface MiddleDotViolation {
  readonly file: string;
  readonly line: number;
  readonly surface: MiddleDotSurface;
  readonly token: string;
  readonly reason: string;
  readonly fix: string;
}

export interface RepoMiddleDotScanOptions {
  readonly repoRoot: string;
  readonly sourceRoots?: readonly string[];
  readonly svgDirs?: readonly string[];
  readonly docFiles?: readonly string[];
}

export interface SvgStructureIssue {
  readonly file: string;
  readonly reason: string;
}

const tokens = /\u00b7|\\(?:xB7|u00B7|u\{0*B7\})|&(?:middot|#0*183|#x0*b7);/gi;
const fix = "separate items with spacing or plain punctuation instead of U+00B7";

function scanText(filePath: string, text: string, surface: MiddleDotSurface, firstLine = 1): MiddleDotViolation[] {
  const file = filePath.replaceAll("\\", "/");
  return text.split("\n").flatMap((line, index) =>
    Array.from(line.matchAll(tokens), ([token]) => ({
      file, line: firstLine + index, surface, token, reason: "middle-dot separator", fix,
    })),
  );
}

export function findMiddleDotsInSource(filePath: string, source: string): MiddleDotViolation[] {
  if (!/\.[cm]?tsx?$/i.test(filePath)) {
    // Rust keeps unit tests in an inline module alongside production code.
    const production = filePath.endsWith(".rs")
      ? source.replace(/^#\[cfg\(test\)\]\s*\nmod tests \{[\s\S]*?^\}/gm, (block) => block.replace(/[^\n]/g, " "))
      : source;
    return scanText(filePath, production, "source");
  }
  const parsed = parseSync(filePath, source);
  if (parsed.errors.length) throw new Error(`${filePath}: ${parsed.errors[0]!.message}`);
  if (!source.match(tokens)) return [];
  const violations: MiddleDotViolation[] = [];
  function inspect(node: { start: number; end: number }): void {
    const raw = source.slice(node.start, node.end);
    if (raw.match(tokens)) violations.push(...scanText(filePath, raw, "source", source.slice(0, node.start).split("\n").length));
  }
  new Visitor({
    Literal(node) { if (typeof node.value === "string") inspect(node); },
    JSXText: inspect,
    TemplateElement: inspect,
  }).visit(parsed.program);
  parsed.comments.forEach(inspect);
  return violations.sort((a, b) => a.line - b.line);
}

export function findMiddleDotsInSvg(filePath: string, svg: string): MiddleDotViolation[] {
  return scanText(filePath, svg, "svg");
}

const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
  JSDOM: new (xml: string, options: { contentType: string }) => {
    window: { close(): void; document: { documentElement: { tagName: string; getAttribute(name: string): string | null } } };
  };
};

function isSvgNumber(value: string): boolean {
  return /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value) && Number.isFinite(Number(value));
}

export function validateSvgWellFormedness(file: string, svg: string): SvgStructureIssue[] {
  try {
    const { window } = new JSDOM(svg, { contentType: "image/svg+xml" });
    try {
      const root = window.document.documentElement;
      if (root.tagName !== "svg") return [{ file, reason: "expected an svg root" }];
      const values = root.getAttribute("viewBox")?.trim().split(/\s*,\s*|\s+/);
      if (values?.length !== 4 || !values.every(isSvgNumber) || Number(values[2]) <= 0 || Number(values[3]) <= 0) {
        return [{ file, reason: "expected a numeric viewBox with positive width and height" }];
      }
      return [];
    } finally {
      window.close();
    }
  } catch (error) {
    return [{ file, reason: String(error) }];
  }
}

export function findMiddleDotsInMarkdown(filePath: string, markdown: string): MiddleDotViolation[] {
  return scanText(filePath, markdown, "doc");
}

const ignored = new Set(["__tests__", "tests", "fixtures", "__fixtures__", "__snapshots__", "target", ".build", "node_modules", "dist"]);

function* files(root: string, dir: string): Generator<string> {
  for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
    const file = `${dir}/${entry.name}`;
    if (entry.isDirectory() && !ignored.has(entry.name.toLowerCase())) yield* files(root, file);
    if (entry.isFile() && !/\.(test|spec)\./.test(entry.name)) yield file;
  }
}

export function scanRepoForMiddleDots(options: RepoMiddleDotScanOptions): MiddleDotViolation[] {
  const read = (file: string) => readFileSync(join(options.repoRoot, file), "utf8");
  const hits: MiddleDotViolation[] = [];
  for (const dir of options.sourceRoots ?? ["src", "apps"]) {
    for (const file of files(options.repoRoot, dir)) {
      if (extname(file) === ".svg") hits.push(...findMiddleDotsInSvg(file, read(file)));
      else if (/^\.(?:[cm]?[jt]sx?|css|html|swift|rs|json)$/.test(extname(file))) hits.push(...findMiddleDotsInSource(file, read(file)));
    }
  }
  for (const dir of options.svgDirs ?? ["docs/screenshots"]) {
    for (const file of files(options.repoRoot, dir)) {
      if (!file.endsWith(".svg")) continue;
      const content = read(file);
      const issues = validateSvgWellFormedness(file, content);
      if (issues.length) throw new Error(`${file}: ${issues[0]!.reason}`);
      hits.push(...findMiddleDotsInSvg(file, content));
    }
  }
  for (const file of options.docFiles ?? ["README.md", "README.zh-CN.md", "docs/ui-standard.md"]) hits.push(...findMiddleDotsInMarkdown(file, read(file)));
  return hits.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
}

export function formatMiddleDotViolations(violations: readonly MiddleDotViolation[]): string[] {
  return violations.map(({ file, line, surface, reason, token, fix }) => `${file}:${line}: [${surface}] ${reason} (${token}); ${fix}`);
}
