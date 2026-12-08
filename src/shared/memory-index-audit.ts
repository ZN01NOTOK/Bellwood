import { utf8Bytes } from "./domain.ts";
import { MEMORY_INDEX_MIN_DESC_BYTES, MEMORY_SHARED_REF_PREFIX } from "./limits.ts";
import { checkMemoryFilePath, checkSharedMemoryRefPath } from "./memory.ts";

const INDEX_TAG_PREFIX = "- [index] ";
const ASCII_PATH_LEAD_RE = /[A-Za-z0-9_.:/-]/;
const NON_ASCII_RE = /[^\u0000-\u007f]/;
const UNICODE_WORD_RE = /[\p{L}\p{N}]/u;
const PATH_TRAILING_RE = /[\p{L}\p{N}_/-]/u;
const PATH_EXT_CHAR_RE = /[\p{L}\p{N}_-]/u;
const PERCENT_SEQ_RE = /(?:%(?!2f|2F)[0-9a-fA-F]{2})+/g;
const MATCHING_DELIM: Readonly<Record<string, string>> = { "<": ">", '"': '"', "`": "`" };

const URL_SCHEME_RE = /^(?:[A-Za-z][A-Za-z0-9+.-]*:\/\/|mailto:)/i;
const URL_SPAN_RE = /[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s<>)"'`]+|\bmailto:[^\s<>)"'`]+/gu;
const DELIMITED_REPO_RES: readonly RegExp[] = [
  /`repo:([^`\n]+)`/gu,
  /<repo:([^>\n]+)>/gu,
  /"repo:([^"\n]+)"/gu,
];
const MARKDOWN_REPO_RE = /\]\(\s*repo:([^)\n]+?)\s*\)/gu;
const BARE_REPO_RE = /(?<![A-Za-z0-9_.:/-])repo:([^\s<>`"'()[\]{}，。；：、（）【】《》！？]+)/gu;
const DELIMITED_SHARED_RES: readonly RegExp[] = [
  /`shared:([^`\n]+)`/gu,
  /<shared:([^>\n]+)>/gu,
  /"shared:([^"\n]+)"/gu,
];
const MARKDOWN_ANGLE_SHARED_RE = /\]\(\s*<shared:([^>\n]+)>\s*\)/gu;
const MARKDOWN_SHARED_RE = /\]\(\s*shared:([^)\n]+?)\s*\)/gu;
const BARE_SHARED_RE = /(?<![A-Za-z0-9_.:/-])shared:([^\s<>`"'()[\]{}，。；：、（）【】《》！？]+)/gu;
const DELIMITED_SPAN_RES: readonly RegExp[] = [
  /`([^`\n]+)`/gu,
  /<([^>\n]+)>/gu,
  /"([^"\n]+)"/gu,
];
const MARKDOWN_LINK_TARGET_RE = /\]\(\s*([^)\s][^)\n]*?)\s*\)/gu;
const NON_LOCAL_DELIMITED_PREFIX_RE = /^(?:(?:skill|mcp|connector):|[A-Za-z]:[\\/]|\\\\|\.\.[\\/]|~[\\/]|\s*\/)/iu;
const DELIMITED_GLOB_RE = /\*|[\\/].*\?|^[^\s]*\?[^\s]*\.[A-Za-z0-9_-]+$/u;
const BARE_NON_LOCAL_RES: readonly RegExp[] = [
  /(?<![A-Za-z0-9_.:/-])(?:skill|mcp|connector):[^\s<>`"'()[\]{}，。；：、（）【】《》！？]+/giu,
  /(?<![A-Za-z0-9_/-])[A-Za-z]:[\\/][^\s<>`"'()[\]{}，。；：、（）【】《》！？]+/gu,
  /(?<![A-Za-z0-9_.:/\\-])\\\\[^\s<>`"'()[\]{}，。；：、（）【】《》！？]+/gu,
  /(?<![A-Za-z0-9_.:/\\-])\.\.[\\/][^\s<>`"'()[\]{}，。；：、（）【】《》！？]+/gu,
  /(?<![A-Za-z0-9_.:/\\-])~[\\/][^\s<>`"'()[\]{}，。；：、（）【】《》！？]+/gu,
  /(?<![\p{L}\p{N}_.:/\\-])\/[A-Za-z0-9_.-][^\s<>`"'()[\]{}，。；：、（）【】《》！？]*/gu,
  /(?<![A-Za-z0-9_.:/\\-])[^\s<>`"'()[\]{}，。；：、（）【】《》！？]*[*?][^\s<>`"'()[\]{}，。；：、（）【】《》！？]*/gu,
];
const DOT_SLASH_LOCAL_RE = /(?<![A-Za-z0-9_.:/\\-])\.\/([^\s<>`"'()[\]{}，。；：、（）【】《》！？]+)/gu;
const LOCAL_DOC_EXT_RE = /\.(?:md|markdown|mdx|txt|rst|adoc|json|yaml|yml|toml|csv|tsv|xml|pdf|log|ini|conf)$/iu;
const BARE_ASCII_LEAD_LOCAL_RE =
  /(?<![\p{Script=Latin}0-9_.:/\\-])((?:[\p{Script=Latin}0-9_][\p{Script=Latin}0-9_.-]*?(?:\/[\p{L}\p{N}_.-]+?){0,2}?)\.(?:md|markdown|mdx|txt|rst|adoc|json|yaml|yml|toml|csv|tsv|xml|pdf|log|ini|conf))(?![A-Za-z0-9_/-]|\.[A-Za-z0-9_\p{L}-])/giu;
const BARE_UNICODE_LOCAL_RE =
  /(?<![\p{L}\p{N}_.:/\\-])((?:[\p{L}\p{N}_][\p{L}\p{N}_.-]*?\/){0,2}?[\p{L}\p{N}_][\p{L}\p{N}_.-]*?\.(?:md|markdown|mdx|txt|rst|adoc|json|yaml|yml|toml|csv|tsv|xml|pdf|log|ini|conf))(?![A-Za-z0-9_/-]|\.[A-Za-z0-9_\p{L}-])/giu;
const COMMON_REPO_CONFIG_NAMES: ReadonlySet<string> = new Set([
  "package.json",
  "package-lock.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "tsconfig.json",
  "jsconfig.json",
  "deno.json",
  "turbo.json",
  "nx.json",
  "biome.json",
  "lerna.json",
  "vercel.json",
  "netlify.toml",
  "renovate.json",
  "components.json",
  "cargo.toml",
  "rustfmt.toml",
  "clippy.toml",
  "rust-toolchain.toml",
  "tauri.conf.json",
  "pyproject.toml",
  "poetry.toml",
  "pdm.toml",
  "pip.conf",
  "tox.ini",
  "pytest.ini",
  "mypy.ini",
  "requirements.txt",
  "constraints.txt",
  "pom.xml",
  "settings.xml",
  "composer.json",
  "pubspec.yaml",
  "androidmanifest.xml",
  "docker-compose.yml",
  "docker-compose.yaml",
  "compose.yml",
  "compose.yaml",
  "helmfile.yaml",
  "chart.yaml",
  "values.yaml",
  "skaffold.yaml",
  "codecov.yml",
  "dependabot.yml",
  "mkdocs.yml",
  "fly.toml",
  "wrangler.toml",
  "wrangler.json",
  "samconfig.toml",
  "serverless.yml",
  "serverless.yaml",
  "bitbucket-pipelines.yml",
  "azure-pipelines.yml",
  "gitlab-ci.yml",
  "buildspec.yml",
  "appspec.yml",
  "pre-commit-config.yaml",
]);
const TSCONFIG_VARIANT_RE = /^tsconfig\.[^/]+\.json$/i;
const TRAILING_SENTENCE_PUNCT_RE = /[.,;:!?]+$/u;
const DESC_NOISE_EDGE_RE = /^[\s\-—–:：,，.。;；、/()（）[\]`'"]+|[\s\-—–:：,，.。;；、/()（）[\]`'"]+$/gu;
const VAGUE_INDEX_TRIGGER_RE =
  /按需|需要时|相关时|有需要时|必要时|做开发前|日常开发前|开发前先读|干活前先读|随时查阅|随时参考|\b(?:as needed|when needed|when relevant|if needed|if relevant|before coding|before development)\b/iu;
const NARROW_INDEX_SCOPE_RE =
  /(?:仅在|只在|仅当|只当)(?!需要时|相关时|有需要时|必要时)|当(?!需要时|相关时|有需要时|必要时)[^\n，。；、]{1,24}(?:时|前)|不读|跳过|无需读|不用读|免读|\b(?:only when(?!\s+(?:needed|relevant)\b)|only if(?!\s+(?:needed|relevant)\b)|only for|only before|skip|do not read|don't read|not for|unless)\b/iu;

export interface IndexPathRef {
  readonly kind: "local" | "shared" | "repo";
  readonly path: string;
  readonly existsInTree: boolean | undefined;
}

export interface IndexEntryAnalysis {
  readonly refs: readonly IndexPathRef[];
  readonly cleanDesc: string;
}

export function toNfc(text: string): string {
  return NON_ASCII_RE.test(text) ? text.normalize("NFC") : text;
}

function isNonAsciiWord(ch: string): boolean {
  return ch !== "" && NON_ASCII_RE.test(ch) && UNICODE_WORD_RE.test(ch);
}

export function decodeNonSlashPercent(text: string): string {
  return text.replace(PERCENT_SEQ_RE, (seq) => {
    try {
      return decodeURIComponent(seq);
    } catch {
      return seq;
    }
  });
}

function stripFragment(raw: string): string {
  const hash = raw.indexOf("#");
  return hash === -1 ? raw : raw.slice(0, hash);
}

function normalizeExtractedPath(raw: string): string {
  let path = stripFragment(raw.trim());
  if (path.includes("%")) path = decodeNonSlashPercent(path);
  if (path.startsWith("./")) path = path.slice(2);
  return toNfc(path);
}

export function matchesMemoryPathInText(text: string, target: string): boolean {
  return findMemoryPathSpans(text, target, true).length > 0;
}

function findMemoryPathSpans(text: string, target: string, stopAfterFirst = false): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  const firstNonAsciiWord = isNonAsciiWord(target[0] ?? "");
  let from = 0;
  while (from <= text.length) {
    const idx = text.indexOf(target, from);
    if (idx === -1) break;
    let leadOk = true;
    let matchStart = idx;
    if (idx > 0) {
      const prev = text[idx - 1]!;
      if (ASCII_PATH_LEAD_RE.test(prev)) {
        const hasDotSlash = idx >= 2 && text.slice(idx - 2, idx) === "./";
        const beforeDotSlash = idx >= 3 ? text[idx - 3]! : "";
        leadOk = hasDotSlash && (idx === 2 || !ASCII_PATH_LEAD_RE.test(beforeDotSlash));
        if (leadOk) matchStart = idx - 2;
      } else if (firstNonAsciiWord && isNonAsciiWord(prev)) {
        leadOk = false;
      }
    }
    const end = idx + target.length;
    const after = end < text.length ? text[end]! : "";
    const afterNext = end + 1 < text.length ? text[end + 1]! : "";
    const openDelim = matchStart > 0 ? text[matchStart - 1]! : "";
    const expectedClose = MATCHING_DELIM[openDelim];
    const delimOk = expectedClose === undefined || after === expectedClose;
    const trailOk =
      after === "" ||
      (!PATH_TRAILING_RE.test(after) && !(after === "." && afterNext !== "" && PATH_EXT_CHAR_RE.test(afterNext)));
    if (leadOk && delimOk && trailOk) {
      let stripStart = matchStart;
      let stripEnd = end;
      if (expectedClose !== undefined && after === expectedClose) {
        stripStart -= 1;
        stripEnd += 1;
      } else if (matchStart >= 2 && text.slice(matchStart - 2, matchStart) === "](" && after === ")") {
        stripStart -= 1;
        stripEnd += 1;
      }
      spans.push([stripStart, stripEnd]);
      if (stopAfterFirst) return spans;
      from = stripEnd;
    } else {
      from = idx + 1;
    }
  }
  return spans;
}

function stripSpansFromText(text: string, spans: readonly [number, number][]): string {
  if (spans.length === 0) return text;
  const sorted = [...spans].sort((a, b) => a[0] - b[0]);
  let out = "";
  let cursor = 0;
  for (const [start, end] of sorted) {
    if (start < cursor) {
      cursor = Math.max(cursor, end);
      continue;
    }
    out += text.slice(cursor, start) + " ";
    cursor = end;
  }
  out += text.slice(cursor);
  return out;
}

function isDelimitedNonLocalTarget(rawInner: string): "url" | "non_local" | null {
  let inner = rawInner.trim();
  if (inner.startsWith("<") && inner.endsWith(">") && inner.length > 2) {
    inner = inner.slice(1, -1).trim();
  }
  if (inner === "") return null;
  if (URL_SCHEME_RE.test(inner)) return "url";
  if (NON_LOCAL_DELIMITED_PREFIX_RE.test(inner) || DELIMITED_GLOB_RE.test(inner)) return "non_local";
  return null;
}

function isCommonRepoConfigPath(path: string): boolean {
  const slash = path.lastIndexOf("/");
  const base = (slash === -1 ? path : path.slice(slash + 1)).toLowerCase();
  return COMMON_REPO_CONFIG_NAMES.has(base) || TSCONFIG_VARIANT_RE.test(base);
}

function extractSharedSpans(
  norm: string,
  sharedPathsDesc: readonly string[] | null,
  overlaps: (start: number, end: number) => boolean,
  claim: (start: number, end: number, strip?: boolean) => void,
  onRef: (path: string) => void,
): void {
  if (!norm.includes(MEMORY_SHARED_REF_PREFIX)) return;
  const found: Array<{ start: number; path: string }> = [];
  const accept = (start: number, end: number, raw: string): void => {
    claim(start, end, true);
    const path = normalizeExtractedPath(raw);
    if (path === "" || path.endsWith("/") || path.includes("<") || path.includes(">")) return;
    found.push({ start, path });
  };

  for (const re of [MARKDOWN_ANGLE_SHARED_RE, MARKDOWN_SHARED_RE]) {
    for (const m of norm.matchAll(re)) {
      const start = m.index + 1;
      const end = m.index + m[0].length;
      if (overlaps(start, end)) continue;
      accept(start, end, m[1]!);
    }
  }
  for (const re of DELIMITED_SHARED_RES) {
    for (const m of norm.matchAll(re)) {
      const start = m.index;
      const end = start + m[0].length;
      if (overlaps(start, end)) continue;
      accept(start, end, m[1]!);
    }
  }
  if (sharedPathsDesc !== null) {
    for (const sharedPath of sharedPathsDesc) {
      const target = `${MEMORY_SHARED_REF_PREFIX}${sharedPath}`;
      for (const [start, end] of findMemoryPathSpans(norm, target)) {
        if (end < norm.length && norm[end] === "#") continue;
        if (overlaps(start, end)) continue;
        accept(start, end, sharedPath);
      }
    }
  }
  for (const m of norm.matchAll(BARE_SHARED_RE)) {
    const cleaned = m[1]!.replace(TRAILING_SENTENCE_PUNCT_RE, "");
    const start = m.index;
    const end = start + MEMORY_SHARED_REF_PREFIX.length + cleaned.length;
    if (cleaned === "" || overlaps(start, end)) continue;
    accept(start, end, cleaned);
  }
  found.sort((a, b) => a.start - b.start);
  for (const item of found) onRef(item.path);
}

export function extractSharedMemoryRefs(
  text: string,
  knownSharedPathsDesc?: readonly string[] | null,
): readonly string[] {
  if (!text.includes(MEMORY_SHARED_REF_PREFIX)) return [];
  const norm = toNfc(text);
  const occupied: Array<[number, number]> = [];
  const overlaps = (start: number, end: number): boolean => occupied.some(([s, e]) => start < e && end > s);
  const claim = (start: number, end: number): void => {
    occupied.push([start, end]);
  };
  for (const m of norm.matchAll(URL_SPAN_RE)) {
    const raw = m[0].replace(TRAILING_SENTENCE_PUNCT_RE, "");
    if (raw === "" || overlaps(m.index, m.index + raw.length)) continue;
    claim(m.index, m.index + raw.length);
  }
  const refs: string[] = [];
  const seen = new Set<string>();
  extractSharedSpans(norm, knownSharedPathsDesc ?? null, overlaps, claim, (path) => {
    if (checkSharedMemoryRefPath(path) !== null || seen.has(path)) return;
    seen.add(path);
    refs.push(path);
  });
  return refs;
}

export function analyzeIndexEntry(
  entryText: string,
  treePathsDesc: readonly string[] | null,
  treeFileSet: ReadonlySet<string> | null,
  sharedPathsDesc: readonly string[] | null = null,
  sharedFileSet: ReadonlySet<string> | null = null,
): IndexEntryAnalysis {
  const body = entryText.startsWith(INDEX_TAG_PREFIX) ? entryText.slice(INDEX_TAG_PREFIX.length) : entryText;
  const norm = toNfc(body);
  const occupied: Array<[number, number]> = [];
  const stripSpans: Array<[number, number]> = [];
  const refs: IndexPathRef[] = [];
  const seen = new Set<string>();

  const overlaps = (start: number, end: number): boolean => occupied.some(([s, e]) => start < e && end > s);
  const claim = (start: number, end: number, strip = false): void => {
    occupied.push([start, end]);
    if (strip) stripSpans.push([start, end]);
  };
  const recordRef = (kind: IndexPathRef["kind"], path: string, existsInTree: boolean | undefined): void => {
    const key = `${kind}:${path}`;
    if (seen.has(key)) return;
    seen.add(key);
    refs.push({ kind, path, existsInTree });
  };

  for (const re of DELIMITED_REPO_RES) {
    for (const m of norm.matchAll(re)) {
      const start = m.index;
      const end = start + m[0].length;
      if (overlaps(start, end)) continue;
      const path = normalizeExtractedPath(m[1]!);
      if (path === "" || path.endsWith("/")) continue;
      claim(start, end, true);
      recordRef("repo", path, undefined);
    }
  }
  for (const m of norm.matchAll(MARKDOWN_REPO_RE)) {
    const start = m.index + 1;
    const end = m.index + m[0].length;
    if (overlaps(start, end)) continue;
    const path = normalizeExtractedPath(m[1]!);
    if (path === "" || path.endsWith("/")) continue;
    claim(start, end, true);
    recordRef("repo", path, undefined);
  }

  for (const re of DELIMITED_SPAN_RES) {
    for (const m of norm.matchAll(re)) {
      const start = m.index;
      const end = start + m[0].length;
      if (overlaps(start, end)) continue;
      const kind = isDelimitedNonLocalTarget(m[1]!);
      if (kind !== null) claim(start, end, kind === "url");
    }
  }
  for (const m of norm.matchAll(MARKDOWN_LINK_TARGET_RE)) {
    const start = m.index + 1;
    const end = m.index + m[0].length;
    if (overlaps(start, end)) continue;
    const kind = isDelimitedNonLocalTarget(m[1]!);
    if (kind !== null) claim(start, end, kind === "url");
  }

  for (const m of norm.matchAll(URL_SPAN_RE)) {
    const raw = m[0].replace(TRAILING_SENTENCE_PUNCT_RE, "");
    if (raw === "" || overlaps(m.index, m.index + raw.length)) continue;
    claim(m.index, m.index + raw.length, true);
  }
  extractSharedSpans(norm, sharedPathsDesc, overlaps, claim, (path) => {
    const valid = checkSharedMemoryRefPath(path) === null;
    recordRef("shared", path, sharedFileSet !== null ? valid && sharedFileSet.has(path) : undefined);
  });
  for (const m of norm.matchAll(BARE_REPO_RE)) {
    const cleaned = m[1]!.replace(TRAILING_SENTENCE_PUNCT_RE, "");
    const start = m.index;
    const end = start + "repo:".length + cleaned.length;
    if (cleaned === "" || overlaps(start, end)) continue;
    const path = normalizeExtractedPath(cleaned);
    if (path === "" || path.endsWith("/")) continue;
    claim(start, end, true);
    recordRef("repo", path, undefined);
  }
  for (const re of BARE_NON_LOCAL_RES) {
    for (const m of norm.matchAll(re)) {
      const start = m.index;
      const end = start + m[0].length;
      if (!overlaps(start, end)) claim(start, end, false);
    }
  }

  if (treePathsDesc !== null) {
    for (const treePath of treePathsDesc) {
      for (const [start, end] of findMemoryPathSpans(norm, treePath)) {
        if (overlaps(start, end)) continue;
        claim(start, end, true);
        recordRef("local", treePath, true);
      }
    }
  }

  for (const m of norm.matchAll(MARKDOWN_LINK_TARGET_RE)) {
    const start = m.index + 1;
    const end = m.index + m[0].length;
    if (overlaps(start, end)) continue;
    const rawTarget = m[1]!;
    if (rawTarget.startsWith("#")) continue;
    const path = normalizeExtractedPath(rawTarget);
    if (checkMemoryFilePath(path) !== null) continue;
    claim(start, end, true);
    recordRef("local", path, treeFileSet !== null ? treeFileSet.has(path) : undefined);
  }

  for (const re of DELIMITED_SPAN_RES) {
    for (const m of norm.matchAll(re)) {
      const start = m.index;
      const end = start + m[0].length;
      if (overlaps(start, end)) continue;
      const inner = stripFragment(m[1]!.trim());
      if (!inner.startsWith("./") && !LOCAL_DOC_EXT_RE.test(inner)) continue;
      const path = normalizeExtractedPath(inner);
      if (checkMemoryFilePath(path) !== null) continue;
      if (!inner.startsWith("./") && isCommonRepoConfigPath(path)) {
        claim(start, end, false);
        continue;
      }
      claim(start, end, true);
      recordRef("local", path, treeFileSet !== null ? treeFileSet.has(path) : undefined);
    }
  }

  for (const m of norm.matchAll(DOT_SLASH_LOCAL_RE)) {
    const cleaned = m[1]!.replace(TRAILING_SENTENCE_PUNCT_RE, "");
    const start = m.index;
    const end = start + 2 + cleaned.length;
    if (cleaned === "" || overlaps(start, end)) continue;
    const path = normalizeExtractedPath(cleaned);
    if (checkMemoryFilePath(path) !== null) continue;
    claim(start, end, true);
    recordRef("local", path, treeFileSet !== null ? treeFileSet.has(path) : undefined);
  }

  // Run ASCII-leading bare matching first so adjacent CJK prose is not absorbed into the path.
  for (const re of [BARE_ASCII_LEAD_LOCAL_RE, BARE_UNICODE_LOCAL_RE]) {
    for (const m of norm.matchAll(re)) {
      const start = m.index;
      const end = start + m[1]!.length;
      if (overlaps(start, end)) continue;
      const path = normalizeExtractedPath(m[1]!);
      if (checkMemoryFilePath(path) !== null) continue;
      if (isCommonRepoConfigPath(path)) {
        claim(start, end, false);
        continue;
      }
      claim(start, end, true);
      recordRef("local", path, treeFileSet !== null ? treeFileSet.has(path) : undefined);
    }
  }

  const stripped = stripSpansFromText(norm, stripSpans)
    .replace(/\[([^\]\n]+)\]/gu, "$1")
    .replace(/\s+/gu, " ")
    .replace(DESC_NOISE_EDGE_RE, "")
    .trim();
  return { refs, cleanDesc: stripped };
}

export function isVagueIndexDescription(cleanDesc: string): boolean {
  if (utf8Bytes(cleanDesc) < MEMORY_INDEX_MIN_DESC_BYTES) return true;
  return VAGUE_INDEX_TRIGGER_RE.test(cleanDesc) && !NARROW_INDEX_SCOPE_RE.test(cleanDesc);
}
