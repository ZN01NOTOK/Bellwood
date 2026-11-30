// Invariant: production code, architecture SVGs, and living user docs never use U+00B7 (or its escapes/HTML entities) as a separator; external vendor error fixtures in tests and historical design snapshots are outside scope.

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

/**
 * Precondition: `filePath` is a repo-relative path and `source` is UTF-8 file text.
 * Postcondition: parses `.ts`/`.tsx` via `oxc-parser` (throwing on syntax errors) and inspects string literals, template quasis, JSXText, and comments for literal U+00B7, Unicode escapes (`\u00b7`, `\u{b7}`), and HTML entities (`&middot;`, `&#183;`, `&#xb7;`); scans non-TS UI/native source files line by line.
 */
export function findMiddleDotsInSource(_filePath: string, _source: string): MiddleDotViolation[] {
  throw new Error("Not implemented");
}

/**
 * Precondition: `filePath` is a repo-relative `.svg` path and `svgText` is UTF-8 SVG markup.
 * Postcondition: returns every line in SVG text nodes, attributes, or markup that contains literal U+00B7, XML/HTML middle-dot entities, or Unicode escapes.
 */
export function findMiddleDotsInSvg(_filePath: string, _svgText: string): MiddleDotViolation[] {
  throw new Error("Not implemented");
}

/**
 * Precondition: `filePath` is a repo-relative `.svg` path and `svgText` is UTF-8 SVG markup.
 * Postcondition: validates single balanced `<svg>...</svg>` root, matching open/close tags, absence of bare unescaped `&` entities outside comments/CDATA, and valid numeric `viewBox` dimensions; returns an empty array when valid.
 */
export function validateSvgWellFormedness(_filePath: string, _svgText: string): SvgStructureIssue[] {
  throw new Error("Not implemented");
}

/**
 * Precondition: `filePath` is a repo-relative living user documentation path and `markdown` is UTF-8 Markdown text.
 * Postcondition: returns every line containing literal U+00B7 or HTML middle-dot entities (`&middot;`, `&#183;`, `&#xb7;`).
 */
export function findMiddleDotsInMarkdown(_filePath: string, _markdown: string): MiddleDotViolation[] {
  throw new Error("Not implemented");
}

/**
 * Precondition: `options.repoRoot` points to the repository root directory.
 * Postcondition: scans production source files under `src/` and `apps/` (excluding tests, snapshots, fixtures), SVGs under `docs/screenshots/`, and living user docs (`README.md`, `README.zh-CN.md`), returning violations sorted by `(file, line)` with POSIX paths.
 */
export function scanRepoForMiddleDots(_options: RepoMiddleDotScanOptions): MiddleDotViolation[] {
  throw new Error("Not implemented");
}

/**
 * Precondition: `violations` is a list of `MiddleDotViolation` records.
 * Postcondition: formats each violation as `<file>:<line>: [<surface>] <reason> (<token>); <fix>`.
 */
export function formatMiddleDotViolations(_violations: readonly MiddleDotViolation[]): string[] {
  throw new Error("Not implemented");
}
