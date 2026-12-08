import { utf8Bytes } from "./domain.ts";
import {
  MEMORY_ENTRY_MAX_BYTES,
  MEMORY_FILE_MAX_BYTES,
  MEMORY_FINDING_CLI_ITEMS_PER_KIND,
  MEMORY_HEADING_MAX_BYTES,
  MEMORY_MAX_FILES,
  MEMORY_PM_TREE_MAX_BYTES,
  MEMORY_RESIDENT_MAX_BYTES,
  MEMORY_ROLE_TREE_MAX_BYTES,
  MEMORY_SHARED_REF_PREFIX,
  MEMORY_UNTIL_MAX_DAYS,
  PM_MEMORY_INDEX_FILE,
} from "./limits.ts";
import {
  diffLocalDays,
  parseLocalDay,
  parseMemory,
  sharedRelPathFromTreePath,
  type LocalDay,
  type MemoryOwner,
  type MemoryTreeItem,
} from "./memory.ts";
import {
  analyzeIndexEntry,
  decodeNonSlashPercent,
  extractSharedMemoryRefs,
  isVagueIndexDescription,
  matchesMemoryPathInText,
  toNfc,
} from "./memory-index-audit.ts";

export type MemoryFinding =
  | { readonly kind: "resident_over_budget"; readonly bytes: number; readonly limit: number }
  | { readonly kind: "loose_text"; readonly line: number; readonly bytes: number }
  | { readonly kind: "entry_too_long"; readonly line: number; readonly bytes: number; readonly limit: number }
  | { readonly kind: "entry_untagged"; readonly line: number }
  | { readonly kind: "until_bad_date"; readonly line: number; readonly raw: string }
  | { readonly kind: "until_too_far"; readonly line: number; readonly day: LocalDay; readonly limit: number }
  | { readonly kind: "until_expired"; readonly line: number; readonly day: LocalDay }
  | { readonly kind: "index_missing_file"; readonly line: number; readonly path: string }
  | { readonly kind: "index_multi_file"; readonly line: number; readonly count: number }
  | { readonly kind: "index_vague_trigger"; readonly line: number }
  | { readonly kind: "file_not_indexed"; readonly path: string }
  | { readonly kind: "file_too_large"; readonly path: string; readonly bytes: number; readonly limit: number }
  | { readonly kind: "tree_over_budget"; readonly bytes: number; readonly limit: number }
  | { readonly kind: "tree_over_count"; readonly count: number; readonly limit: number }
  | {
      readonly kind: "shared_file_drift";
      readonly path: string;
      readonly reason: "diverged" | "duplicate";
      readonly owners: readonly string[];
      readonly bytes: number;
    };

export type MemoryFindingKind = MemoryFinding["kind"];

export interface MemoryFindingGroupOf<K extends MemoryFindingKind> {
  readonly kind: K;
  readonly blocksAgentWrite: boolean;
  readonly findings: readonly Extract<MemoryFinding, { readonly kind: K }>[];
}

export type MemoryFindingGroup<K extends MemoryFindingKind = MemoryFindingKind> = K extends MemoryFindingKind
  ? MemoryFindingGroupOf<K>
  : never;

export interface MemoryRulePolicy {
  readonly scope: "resident" | "entry" | "tree";
  readonly blocksAgentWrite: boolean;
}

export const MEMORY_RULES = {
  resident_over_budget: { scope: "resident", blocksAgentWrite: true },
  loose_text: { scope: "resident", blocksAgentWrite: true },
  entry_too_long: { scope: "entry", blocksAgentWrite: true },
  entry_untagged: { scope: "entry", blocksAgentWrite: true },
  until_bad_date: { scope: "entry", blocksAgentWrite: true },
  until_too_far: { scope: "entry", blocksAgentWrite: true },
  until_expired: { scope: "entry", blocksAgentWrite: true },
  index_missing_file: { scope: "tree", blocksAgentWrite: false },
  index_multi_file: { scope: "entry", blocksAgentWrite: false },
  index_vague_trigger: { scope: "entry", blocksAgentWrite: false },
  file_not_indexed: { scope: "tree", blocksAgentWrite: false },
  file_too_large: { scope: "tree", blocksAgentWrite: false },
  tree_over_budget: { scope: "tree", blocksAgentWrite: false },
  tree_over_count: { scope: "tree", blocksAgentWrite: false },
  shared_file_drift: { scope: "tree", blocksAgentWrite: false },
} as const satisfies Record<MemoryFinding["kind"], MemoryRulePolicy>;

export interface MemoryAudit {
  readonly residentBytes: number;
  readonly findings: readonly MemoryFinding[];
  readonly digest: string;
}

export interface AuditMemoryInput {
  readonly owner: MemoryOwner["kind"];
  readonly resident: string;
  readonly tree: readonly MemoryTreeItem[] | null;
  readonly today: LocalDay;
  /** Role owner: available PM shared relative paths (without leading shared/). */
  readonly sharedFiles?: readonly string[] | null;
  /** PM owner: PM tree paths (e.g. shared/ui.md) indexed by active roles. */
  readonly externallyIndexedPaths?: ReadonlySet<string> | readonly string[] | null;
}

export type MemoryWriteVerdict =
  | { readonly ok: true }
  | { readonly ok: false; readonly findings: readonly MemoryFinding[] };

function createMemoryIndexMatcher(resident: string): (relPath: string) => boolean {
  const normalized = toNfc(resident);
  const decoded = normalized.includes("%") ? toNfc(decodeNonSlashPercent(normalized)) : normalized;
  const hasDecoded = decoded !== normalized;
  return (relPath: string): boolean => {
    if (relPath === "") return false;
    const target = toNfc(relPath);
    if (matchesMemoryPathInText(normalized, target)) return true;
    return hasDecoded && matchesMemoryPathInText(decoded, target);
  };
}

export function isMemoryFileIndexed(resident: string, relPath: string): boolean {
  if (relPath === "") return false;
  return createMemoryIndexMatcher(resident)(relPath);
}

const BAD_UNTIL_RE = /^- \[until(?:\s+([^\]]*))?\](?: |$)/;

function extractBadUntilRaw(entryText: string): string | null {
  const nl = entryText.indexOf("\n");
  const firstLine = nl === -1 ? entryText : entryText.slice(0, nl);
  const m = BAD_UNTIL_RE.exec(firstLine);
  if (m === null) return null;
  const raw = (m[1] ?? "").trim();
  return raw !== "" && parseLocalDay(raw) !== null ? null : raw;
}

function sha256Hex(text: string): string {
  const bytes = new TextEncoder().encode(text);
  const K = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ];
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Int32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getInt32(offset + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15]!, 7) ^ rotr(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3);
      const s1 = rotr(w[i - 2]!, 17) ^ rotr(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) | 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + K[i]! + w[i]!) | 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) | 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) | 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) | 0;
    }
    h0 = (h0 + a) | 0;
    h1 = (h1 + b) | 0;
    h2 = (h2 + c) | 0;
    h3 = (h3 + d) | 0;
    h4 = (h4 + e) | 0;
    h5 = (h5 + f) | 0;
    h6 = (h6 + g) | 0;
    h7 = (h7 + h) | 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7].map((v) => (v >>> 0).toString(16).padStart(8, "0")).join("");
}

export function auditMemory(input: AuditMemoryInput): MemoryAudit {
  const { owner, resident, tree, today } = input;
  const residentBytes = utf8Bytes(resident);
  const findings: MemoryFinding[] = [];
  if (residentBytes > MEMORY_RESIDENT_MAX_BYTES) {
    findings.push({ kind: "resident_over_budget", bytes: residentBytes, limit: MEMORY_RESIDENT_MAX_BYTES });
  }
  const treeFiles =
    tree === null
      ? null
      : tree
          .filter((item) => !item.isDir && item.path.toLowerCase() !== PM_MEMORY_INDEX_FILE.toLowerCase())
          .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const treePathsDesc =
    treeFiles === null
      ? null
      : treeFiles.map((file) => toNfc(file.path)).sort((a, b) => b.length - a.length || (a < b ? -1 : a > b ? 1 : 0));
  const treeFileSet = treePathsDesc === null ? null : new Set(treePathsDesc);

  let sharedPathsDesc: string[] | null = null;
  if (owner === "pm" && treeFiles !== null) {
    const derived: string[] = [];
    for (const file of treeFiles) {
      const rel = sharedRelPathFromTreePath(toNfc(file.path));
      if (rel !== null) derived.push(rel);
    }
    sharedPathsDesc = derived.sort((a, b) => b.length - a.length || (a < b ? -1 : a > b ? 1 : 0));
  } else if (input.sharedFiles !== undefined && input.sharedFiles !== null) {
    sharedPathsDesc = input.sharedFiles
      .map((path) => toNfc(path))
      .sort((a, b) => b.length - a.length || (a < b ? -1 : a > b ? 1 : 0));
  }
  const sharedFileSet = sharedPathsDesc === null ? null : new Set(sharedPathsDesc);

  const parsed = parseMemory(resident);
  const lineFindings: Array<Extract<MemoryFinding, { readonly line: number }>> = [];
  for (const loose of parsed.looseLines) {
    lineFindings.push({ kind: "loose_text", line: loose.line, bytes: loose.bytes });
  }
  for (const entry of parsed.entries) {
    if (entry.bytes > MEMORY_ENTRY_MAX_BYTES) {
      lineFindings.push({ kind: "entry_too_long", line: entry.line, bytes: entry.bytes, limit: MEMORY_ENTRY_MAX_BYTES });
    }
    if (entry.tag === null) {
      const badRaw = extractBadUntilRaw(entry.text);
      if (badRaw !== null) lineFindings.push({ kind: "until_bad_date", line: entry.line, raw: badRaw });
      else lineFindings.push({ kind: "entry_untagged", line: entry.line });
    } else if (entry.tag.kind === "until") {
      const delta = diffLocalDays(today, entry.tag.day);
      if (delta < 0) lineFindings.push({ kind: "until_expired", line: entry.line, day: entry.tag.day });
      else if (delta > MEMORY_UNTIL_MAX_DAYS) {
        lineFindings.push({ kind: "until_too_far", line: entry.line, day: entry.tag.day, limit: MEMORY_UNTIL_MAX_DAYS });
      }
    } else if (entry.tag.kind === "index") {
      const analysis = analyzeIndexEntry(entry.text, treePathsDesc, treeFileSet, sharedPathsDesc, sharedFileSet);
      for (const ref of analysis.refs) {
        if (ref.kind === "local" && treeFileSet !== null && ref.existsInTree === false) {
          lineFindings.push({ kind: "index_missing_file", line: entry.line, path: ref.path });
        } else if (ref.kind === "shared" && sharedFileSet !== null && ref.existsInTree === false) {
          lineFindings.push({
            kind: "index_missing_file",
            line: entry.line,
            path: `${MEMORY_SHARED_REF_PREFIX}${ref.path}`,
          });
        }
      }
      if (analysis.refs.length >= 2) {
        lineFindings.push({ kind: "index_multi_file", line: entry.line, count: analysis.refs.length });
      }
      if (isVagueIndexDescription(analysis.cleanDesc)) {
        lineFindings.push({ kind: "index_vague_trigger", line: entry.line });
      }
    }
  }
  lineFindings.sort((a, b) => a.line - b.line);
  findings.push(...lineFindings);
  if (treeFiles !== null) {
    const isIndexed = treeFiles.length > 0 ? createMemoryIndexMatcher(resident) : null;
    const externalSet =
      input.externallyIndexedPaths == null
        ? null
        : new Set(Array.from(input.externallyIndexedPaths, (path) => toNfc(path)));
    const pmSharedRefs =
      owner === "pm" && treeFiles.length > 0 ? new Set(extractSharedMemoryRefs(resident, sharedPathsDesc)) : null;
    let totalBytes = 0;
    for (const file of treeFiles) {
      totalBytes += file.bytes;
      const nfcPath = toNfc(file.path);
      const sharedRel = owner === "pm" ? sharedRelPathFromTreePath(nfcPath) : null;
      const indexed =
        isIndexed!(file.path) ||
        (externalSet !== null && externalSet.has(nfcPath)) ||
        (sharedRel !== null && pmSharedRefs !== null && pmSharedRefs.has(sharedRel));
      if (!indexed) findings.push({ kind: "file_not_indexed", path: file.path });
      if (file.bytes > MEMORY_FILE_MAX_BYTES) {
        findings.push({ kind: "file_too_large", path: file.path, bytes: file.bytes, limit: MEMORY_FILE_MAX_BYTES });
      }
    }
    const treeLimit = owner === "pm" ? MEMORY_PM_TREE_MAX_BYTES : MEMORY_ROLE_TREE_MAX_BYTES;
    if (totalBytes > treeLimit) findings.push({ kind: "tree_over_budget", bytes: totalBytes, limit: treeLimit });
    if (treeFiles.length > MEMORY_MAX_FILES) {
      findings.push({ kind: "tree_over_count", count: treeFiles.length, limit: MEMORY_MAX_FILES });
    }
  }
  const digest = findings.length === 0 ? "" : sha256Hex(JSON.stringify(findings));
  return { residentBytes, findings, digest };
}

export function appendMemoryAuditFindings(
  base: MemoryAudit,
  extra: readonly MemoryFinding[],
): MemoryAudit {
  if (extra.length === 0) return base;
  const findings = [...base.findings, ...extra];
  return {
    residentBytes: base.residentBytes,
    findings,
    digest: sha256Hex(JSON.stringify(findings)),
  };
}

function countMap(values: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return counts;
}

function takeCount(counts: Map<string, number>, key: string): boolean {
  const n = counts.get(key) ?? 0;
  if (n <= 0) return false;
  counts.set(key, n - 1);
  return true;
}

export function agentMemoryWriteVerdict(previous: string, next: string, today: LocalDay): MemoryWriteVerdict {
  const nextAudit = auditMemory({ owner: "pm", resident: next, tree: null, today });
  const blocking = nextAudit.findings.filter((f) => MEMORY_RULES[f.kind].blocksAgentWrite);
  if (blocking.length === 0) return { ok: true };
  if (utf8Bytes(next) >= utf8Bytes(previous)) return { ok: false, findings: blocking };

  const prevParsed = parseMemory(previous);
  const nextParsed = parseMemory(next);
  const blockingEntryLines = new Set<number>();
  for (const finding of blocking) {
    if (MEMORY_RULES[finding.kind].scope === "entry" && "line" in finding) {
      blockingEntryLines.add(finding.line);
    }
  }
  const prevEntries = countMap(prevParsed.entries.map((e) => e.text));
  const prevLoose = countMap(prevParsed.looseLines.map((l) => l.text));
  for (const entry of nextParsed.entries) {
    if (!blockingEntryLines.has(entry.line)) continue;
    if (!takeCount(prevEntries, entry.text)) return { ok: false, findings: blocking };
  }
  for (const loose of nextParsed.looseLines) {
    if (!takeCount(prevLoose, loose.text)) return { ok: false, findings: blocking };
  }
  return { ok: true };
}

export function formatMemoryBytes(bytes: number, locale: "zh" | "en" = "en"): string {
  if (bytes < 1024) return locale === "zh" ? `${bytes} 字节` : `${bytes} B`;
  if (bytes < 1024 * 1024) {
    const kb = bytes / 1024;
    return Number.isInteger(kb) ? `${kb} KB` : `${Number(kb.toFixed(1))} KB`;
  }
  const mb = bytes / (1024 * 1024);
  return Number.isInteger(mb) ? `${mb} MB` : `${Number(mb.toFixed(2))} MB`;
}

type FindingBuckets = { [K in MemoryFindingKind]: Extract<MemoryFinding, { readonly kind: K }>[] };

function emptyBuckets(): FindingBuckets {
  return {
    resident_over_budget: [],
    loose_text: [],
    entry_too_long: [],
    entry_untagged: [],
    until_bad_date: [],
    until_too_far: [],
    until_expired: [],
    index_missing_file: [],
    index_multi_file: [],
    index_vague_trigger: [],
    file_not_indexed: [],
    file_too_large: [],
    tree_over_budget: [],
    tree_over_count: [],
    shared_file_drift: [],
  };
}

export function groupMemoryFindings(findings: readonly MemoryFinding[]): readonly MemoryFindingGroup[] {
  if (findings.length === 0) return [];
  const buckets = emptyBuckets();
  for (const finding of findings) {
    switch (finding.kind) {
      case "resident_over_budget":
        buckets.resident_over_budget.push(finding);
        break;
      case "loose_text":
        buckets.loose_text.push(finding);
        break;
      case "entry_too_long":
        buckets.entry_too_long.push(finding);
        break;
      case "entry_untagged":
        buckets.entry_untagged.push(finding);
        break;
      case "until_bad_date":
        buckets.until_bad_date.push(finding);
        break;
      case "until_too_far":
        buckets.until_too_far.push(finding);
        break;
      case "until_expired":
        buckets.until_expired.push(finding);
        break;
      case "index_missing_file":
        buckets.index_missing_file.push(finding);
        break;
      case "index_multi_file":
        buckets.index_multi_file.push(finding);
        break;
      case "index_vague_trigger":
        buckets.index_vague_trigger.push(finding);
        break;
      case "file_not_indexed":
        buckets.file_not_indexed.push(finding);
        break;
      case "file_too_large":
        buckets.file_too_large.push(finding);
        break;
      case "tree_over_budget":
        buckets.tree_over_budget.push(finding);
        break;
      case "tree_over_count":
        buckets.tree_over_count.push(finding);
        break;
      case "shared_file_drift":
        buckets.shared_file_drift.push(finding);
        break;
      default: {
        const _exhaustive: never = finding;
        throw new Error(`Unexpected finding: ${String(_exhaustive)}`);
      }
    }
  }
  const groups: MemoryFindingGroup[] = [];
  for (const kind of Object.keys(MEMORY_RULES) as MemoryFindingKind[]) {
    const list = buckets[kind];
    if (list.length > 0) {
      groups.push({ kind, blocksAgentWrite: MEMORY_RULES[kind].blocksAgentWrite, findings: list } as MemoryFindingGroup);
    }
  }
  return groups;
}

export function formatMemoryFinding(finding: MemoryFinding, locale: "zh" | "en"): string {
  if (locale === "zh") {
    switch (finding.kind) {
      case "resident_over_budget":
        return `全文 ${formatMemoryBytes(finding.bytes, "zh")}，上限 ${formatMemoryBytes(finding.limit, "zh")}：精简结论，把长细节挪到记忆目录文件并用 - [index] 仅在<具体场景>时读 <文件>（<日常场景>不读）索引`;
      case "loose_text":
        return `第 ${finding.line} 行是条目外正文或超长标题（${formatMemoryBytes(finding.bytes, "zh")}，标题上限 ${MEMORY_HEADING_MAX_BYTES} 字节）：并入上面条目、删掉，或把细节挪到记忆目录文件再加 - [index] 仅在<具体场景>时读 <文件>（<日常场景>不读）`;
      case "entry_too_long":
        return `第 ${finding.line} 行条目 ${formatMemoryBytes(finding.bytes, "zh")}，单条上限 ${formatMemoryBytes(finding.limit, "zh")}：只写结论，为什么写进 --reason，细节挪到记忆目录文件再加 - [index] 仅在<具体场景>时读 <文件>（<日常场景>不读）`;
      case "entry_untagged":
        return `第 ${finding.line} 行没有开头标记：用 [rule]、[index] 或 [until YYYY-MM-DD]（旧标记映射：[user] 和 [feedback] 改 [rule]，[reference] 改 [index]，[project] 改 [until YYYY-MM-DD] 或 [rule]）`;
      case "until_bad_date":
        return `第 ${finding.line} 行 [until ${finding.raw}] 日期格式不对：改成有效的 YYYY-MM-DD`;
      case "until_too_far":
        return `第 ${finding.line} 行 [until ${finding.day}] 超过 ${finding.limit} 天上限：缩短到 ${finding.limit} 天内，或长期有效的改成 [rule]`;
      case "until_expired":
        return `第 ${finding.line} 行 [until ${finding.day}] 已过期：还成立就改日期，不成立就删`;
      case "index_missing_file": {
        const isShared = finding.path.startsWith(MEMORY_SHARED_REF_PREFIX);
        return `第 ${finding.line} 行 [index] 引用的 ${finding.path} 不在${isShared ? "项目共享目录 shared/" : "记忆目录"}里：核对路径、补建文件，或删掉死链`;
      }
      case "index_multi_file":
        return `第 ${finding.line} 行 [index] 引用了 ${finding.count} 个文件：拆成 1 文件 1 条目，避免无关文件被一并读入`;
      case "index_vague_trigger":
        return `第 ${finding.line} 行 [index] 触发条件过短或过于宽泛：改成 - [index] 仅在<具体场景>时读 <文件>（<日常场景>不读）`;
      case "file_not_indexed":
        return `文件 ${finding.path} 没有被记忆索引：加一条 - [index] 仅在<具体场景>时读 ${finding.path}（<日常场景>不读），或删掉无用文件`;
      case "file_too_large":
        return `文件 ${finding.path} 有 ${formatMemoryBytes(finding.bytes, "zh")}，单文件上限 ${formatMemoryBytes(finding.limit, "zh")}：拆分或精简`;
      case "tree_over_budget":
        return `记忆目录文件共 ${formatMemoryBytes(finding.bytes, "zh")}，上限 ${formatMemoryBytes(finding.limit, "zh")}：清理或精简过时文件`;
      case "tree_over_count":
        return `记忆目录有 ${finding.count} 个文件，上限 ${finding.limit} 个：合并或清理无用文件`;
      case "shared_file_drift":
        return finding.reason === "diverged"
          ? `文件 ${finding.path} 在 ${finding.owners.join("、")} 间内容不一致（已漂移）：统一后移到 shared/${finding.path}，并在角色记忆里改用 shared:${finding.path} 引用`
          : `文件 ${finding.path}（${formatMemoryBytes(finding.bytes, "zh")}）在 ${finding.owners.join("、")} 间重复存放：移到 shared/${finding.path}，并在角色记忆里改用 shared:${finding.path} 引用`;
    }
  }
  switch (finding.kind) {
    case "resident_over_budget":
      return `Total ${formatMemoryBytes(finding.bytes, "en")} exceeds the ${formatMemoryBytes(finding.limit, "en")} limit: keep only conclusions, move long details to a memory file, and add - [index] Read <file> only when <specific trigger> (skip for <routine>)`;
    case "loose_text":
      return `Line ${finding.line} is text outside an entry or a heading over ${MEMORY_HEADING_MAX_BYTES} B (${formatMemoryBytes(finding.bytes, "en")}): merge it into the entry above, delete it, or move detail to a memory file behind - [index] Read <file> only when <specific trigger> (skip for <routine>)`;
    case "entry_too_long":
      return `Line ${finding.line} entry is ${formatMemoryBytes(finding.bytes, "en")} (limit ${formatMemoryBytes(finding.limit, "en")}): keep only the rule, put the reason in --reason, and move detail to a file behind - [index] Read <file> only when <specific trigger> (skip for <routine>)`;
    case "entry_untagged":
      return `Line ${finding.line} has no leading tag: use [rule], [index], or [until YYYY-MM-DD] (legacy mapping: [user] and [feedback] -> [rule], [reference] -> [index], [project] -> [until YYYY-MM-DD] or [rule])`;
    case "until_bad_date":
      return `Line ${finding.line} has invalid [until ${finding.raw}] date: use a valid YYYY-MM-DD date`;
    case "until_too_far":
      return `Line ${finding.line} [until ${finding.day}] is more than ${finding.limit} days away: shorten to within ${finding.limit} days or change durable rules to [rule]`;
    case "until_expired":
      return `Line ${finding.line} [until ${finding.day}] has expired: update the date if still true, or delete it`;
    case "index_missing_file": {
      const isShared = finding.path.startsWith(MEMORY_SHARED_REF_PREFIX);
      return `Line ${finding.line} [index] references missing file ${finding.path}: fix the path, create the file${isShared ? " under shared/" : ""}, or remove the dead link`;
    }
    case "index_multi_file":
      return `Line ${finding.line} [index] references ${finding.count} files: split into one file per entry so unrelated files are not read together`;
    case "index_vague_trigger":
      return `Line ${finding.line} [index] trigger is too short or vague: write - [index] Read <file> only when <specific trigger> (skip for <routine>)`;
    case "file_not_indexed":
      return `File ${finding.path} is not indexed: add - [index] Read ${finding.path} only when <specific trigger> (skip for <routine>), or delete the unused file`;
    case "file_too_large":
      return `File ${finding.path} is ${formatMemoryBytes(finding.bytes, "en")} (limit ${formatMemoryBytes(finding.limit, "en")}): split or trim it`;
    case "tree_over_budget":
      return `Memory files total ${formatMemoryBytes(finding.bytes, "en")} (limit ${formatMemoryBytes(finding.limit, "en")}): trim or remove stale files`;
    case "tree_over_count":
      return `Memory directory has ${finding.count} files (limit ${finding.limit}): merge or remove unused files`;
    case "shared_file_drift":
      return finding.reason === "diverged"
        ? `File ${finding.path} differs across ${finding.owners.join(", ")}: consolidate into shared/${finding.path} and reference shared:${finding.path}`
        : `File ${finding.path} (${formatMemoryBytes(finding.bytes, "en")}) is duplicated across ${finding.owners.join(", ")}: move to shared/${finding.path} and reference shared:${finding.path}`;
  }
}

function formatGroupMeta(
  group: MemoryFindingGroup,
  locale: "zh" | "en",
): { header: string; items: readonly string[] } | null {
  const n = group.findings.length;
  switch (group.kind) {
    case "resident_over_budget":
    case "tree_over_budget":
    case "tree_over_count":
      return null;
    case "loose_text":
      return locale === "zh"
        ? {
            header: `条目外正文或超长标题（${n} 处）：标题上限 ${MEMORY_HEADING_MAX_BYTES} 字节；并入上面条目、删掉，或把细节挪到记忆目录文件再加 - [index] 仅在<具体场景>时读 <文件>（<日常场景>不读）`,
            items: group.findings.map((f) => `第 ${f.line} 行（${formatMemoryBytes(f.bytes, "zh")}）`),
          }
        : {
            header: `Text outside entries or long headings (${n}): headings limit ${MEMORY_HEADING_MAX_BYTES} B; merge into the entry above, delete, or move detail to a memory file behind - [index] Read <file> only when <specific trigger> (skip for <routine>)`,
            items: group.findings.map((f) => `Line ${f.line} (${formatMemoryBytes(f.bytes, "en")})`),
          };
    case "entry_too_long": {
      const limit = group.findings[0]!.limit;
      return locale === "zh"
        ? {
            header: `单条超长（${n} 处）：单条上限 ${formatMemoryBytes(limit, "zh")}；只写结论，为什么写进 --reason，细节挪到记忆目录文件再加 - [index] 仅在<具体场景>时读 <文件>（<日常场景>不读）`,
            items: group.findings.map((f) => `第 ${f.line} 行（${formatMemoryBytes(f.bytes, "zh")}）`),
          }
        : {
            header: `Entries over limit (${n}): limit ${formatMemoryBytes(limit, "en")}; keep only the rule, put the reason in --reason, and move detail to a file behind - [index] Read <file> only when <specific trigger> (skip for <routine>)`,
            items: group.findings.map((f) => `Line ${f.line} (${formatMemoryBytes(f.bytes, "en")})`),
          };
    }
    case "entry_untagged":
      return locale === "zh"
        ? {
            header: `缺少开头标记（${n} 处）：用 [rule]、[index] 或 [until YYYY-MM-DD]（旧标记映射：[user] 和 [feedback] 改 [rule]，[reference] 改 [index]，[project] 改 [until YYYY-MM-DD] 或 [rule]）`,
            items: group.findings.map((f) => `第 ${f.line} 行`),
          }
        : {
            header: `Missing leading tags (${n}): use [rule], [index], or [until YYYY-MM-DD] (legacy mapping: [user] and [feedback] -> [rule], [reference] -> [index], [project] -> [until YYYY-MM-DD] or [rule])`,
            items: group.findings.map((f) => `Line ${f.line}`),
          };
    case "until_bad_date":
      return locale === "zh"
        ? {
            header: `[until] 日期格式不对（${n} 处）：改成有效的 YYYY-MM-DD`,
            items: group.findings.map((f) => `第 ${f.line} 行（${f.raw === "" ? "空日期" : f.raw}）`),
          }
        : {
            header: `Invalid [until] dates (${n}): use a valid YYYY-MM-DD date`,
            items: group.findings.map((f) => `Line ${f.line} (${f.raw === "" ? "empty" : f.raw})`),
          };
    case "until_too_far": {
      const limit = group.findings[0]!.limit;
      return locale === "zh"
        ? {
            header: `[until] 超过 ${limit} 天上限（${n} 处）：缩短到 ${limit} 天内，或长期有效的改成 [rule]`,
            items: group.findings.map((f) => `第 ${f.line} 行（${f.day}）`),
          }
        : {
            header: `[until] dates over ${limit} days (${n}): shorten to within ${limit} days or change durable rules to [rule]`,
            items: group.findings.map((f) => `Line ${f.line} (${f.day})`),
          };
    }
    case "until_expired":
      return locale === "zh"
        ? {
            header: `[until] 已过期（${n} 处）：还成立就改日期，不成立就删`,
            items: group.findings.map((f) => `第 ${f.line} 行（${f.day}）`),
          }
        : {
            header: `Expired [until] entries (${n}): update the date if still true, or delete`,
            items: group.findings.map((f) => `Line ${f.line} (${f.day})`),
          };
    case "index_missing_file":
      return locale === "zh"
        ? {
            header: `失效索引路径（${n} 处）：核对路径、补建文件，或删掉死链`,
            items: group.findings.map((f) => `第 ${f.line} 行（${f.path}）`),
          }
        : {
            header: `Broken [index] links (${n}): fix the path, create the file, or remove the dead link`,
            items: group.findings.map((f) => `Line ${f.line} (${f.path})`),
          };
    case "index_multi_file":
      return locale === "zh"
        ? {
            header: `单条索引多个文件（${n} 处）：拆成 1 文件 1 条目，避免无关文件被一并读入`,
            items: group.findings.map((f) => `第 ${f.line} 行（${f.count} 个文件）`),
          }
        : {
            header: `[index] entries listing multiple files (${n}): split into one file per entry`,
            items: group.findings.map((f) => `Line ${f.line} (${f.count} files)`),
          };
    case "index_vague_trigger":
      return locale === "zh"
        ? {
            header: `[index] 触发条件过短或宽泛（${n} 处）：写成 - [index] 仅在<具体场景>时读 <文件>（<日常场景>不读）`,
            items: group.findings.map((f) => `第 ${f.line} 行`),
          }
        : {
            header: `Vague [index] triggers (${n}): write - [index] Read <file> only when <specific trigger> (skip for <routine>)`,
            items: group.findings.map((f) => `Line ${f.line}`),
          };
    case "file_not_indexed":
      return locale === "zh"
        ? {
            header: `未索引文件（${n} 个）：加一条 - [index] 仅在<具体场景>时读 <文件>（<日常场景>不读），或删掉无用文件`,
            items: group.findings.map((f) => f.path),
          }
        : {
            header: `Unindexed memory files (${n}): add - [index] Read <file> only when <specific trigger> (skip for <routine>), or delete unused files`,
            items: group.findings.map((f) => f.path),
          };
    case "file_too_large": {
      const limit = group.findings[0]!.limit;
      return locale === "zh"
        ? {
            header: `单文件超限（${n} 个）：单文件上限 ${formatMemoryBytes(limit, "zh")}；拆分或精简`,
            items: group.findings.map((f) => `${f.path}（${formatMemoryBytes(f.bytes, "zh")}）`),
          }
        : {
            header: `Memory files over limit (${n}): limit ${formatMemoryBytes(limit, "en")}; split or trim`,
            items: group.findings.map((f) => `${f.path} (${formatMemoryBytes(f.bytes, "en")})`),
          };
    }
    case "shared_file_drift":
      return locale === "zh"
        ? {
            header: `跨角色同名或重复文件（${n} 处）：移到 shared/ 并在角色记忆里用 shared:<文件> 引用`,
            items: group.findings.map(
              (f) =>
                `${f.path}（${f.reason === "diverged" ? "已漂移" : `重复 ${formatMemoryBytes(f.bytes, "zh")}`}：${f.owners.join("、")}）`,
            ),
          }
        : {
            header: `Duplicated or drifted files across roles (${n}): move to shared/ and reference shared:<file> in role memory`,
            items: group.findings.map(
              (f) =>
                `${f.path} (${f.reason === "diverged" ? "differs" : `duplicate ${formatMemoryBytes(f.bytes, "en")}`}: ${f.owners.join(", ")})`,
            ),
          };
  }
}

export function formatMemoryFindings(
  findings: readonly MemoryFinding[],
  locale: "zh" | "en",
  options?: { readonly maxItemsPerKind?: number },
): string {
  const cap = Math.max(0, Math.floor(options?.maxItemsPerKind ?? MEMORY_FINDING_CLI_ITEMS_PER_KIND));
  const lines: string[] = [];
  for (const group of groupMemoryFindings(findings)) {
    const meta = group.findings.length > 1 ? formatGroupMeta(group, locale) : null;
    if (meta === null) {
      for (const finding of group.findings) lines.push(`- ${formatMemoryFinding(finding, locale)}`);
      continue;
    }
    lines.push(`- ${meta.header}`);
    const total = meta.items.length;
    if (total <= cap) {
      lines.push(locale === "zh" ? `  涉及：${meta.items.join("、")}` : `  Items: ${meta.items.join(", ")}`);
    } else if (cap === 0) {
      lines.push(locale === "zh" ? `  （共 ${total} 项已折叠）` : `  (${total} items folded)`);
    } else {
      const shown = meta.items.slice(0, cap);
      const rest = total - cap;
      lines.push(
        locale === "zh"
          ? `  前 ${cap} 项：${shown.join("、")}（其余 ${rest} 项已折叠，共 ${total} 项）`
          : `  First ${cap}: ${shown.join(", ")} (${rest} more folded, ${total} total)`,
      );
    }
  }
  return lines.join("\n");
}

export function formatMemoryWriteRejection(findings: readonly MemoryFinding[], locale: "zh" | "en" = "zh"): string {
  const list = formatMemoryFindings(findings, locale);
  if (locale === "zh") {
    return [
      "记忆没有保存，请改完再写回：",
      list,
      "只要全文比原来短，并且没有写出新的不合格条目或条目外正文，就能先存下：可以分几次删、改，旧的不合格条目留到下次再改。",
    ].join("\n");
  }
  return [
    "Memory was not saved. Fix these findings and write again:",
    list,
    "A write shorter than the previous text is accepted as long as every remaining blocking entry and loose line already existed verbatim.",
  ].join("\n");
}
