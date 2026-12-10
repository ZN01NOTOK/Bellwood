import { utf8Bytes, type PmId } from "./domain.ts";
import {
  MAX_PM_MEMORY_FILE_NAME_CHARS,
  MEMORY_HEADING_MAX_BYTES,
  MEMORY_SHARED_DIR,
  MEMORY_TREE_MAX_DEPTH,
  PM_MEMORY_INDEX_FILE,
} from "./limits.ts";
import { isSecretFileName } from "./readonly-policy.ts";

export type WorkerRoleId = number;

export type MemoryOwner =
  | { readonly kind: "pm"; readonly pmId: PmId }
  | { readonly kind: "role"; readonly roleId: WorkerRoleId };

export type MemoryOwnerKey = `pm:${PmId}` | `role:${WorkerRoleId}`;

export type LocalDay = string & { readonly __brand: "LocalDay" };

export type MemoryTag =
  | { readonly kind: "rule" }
  | { readonly kind: "index" }
  | { readonly kind: "until"; readonly day: LocalDay };

export interface MemoryEntry {
  readonly line: number;
  readonly tag: MemoryTag | null;
  readonly text: string;
  readonly bytes: number;
}

export interface MemoryLooseLine {
  readonly line: number;
  readonly text: string;
  readonly bytes: number;
}

export interface ParsedMemory {
  readonly entries: readonly MemoryEntry[];
  readonly looseLines: readonly MemoryLooseLine[];
  readonly looseBytes: number;
}

export interface MemoryTreeItem {
  readonly path: string;
  readonly bytes: number;
  readonly isDir: boolean;
  readonly updatedAt?: number;
}

export interface MemoryFileDetail {
  readonly path: string;
  readonly content: string;
  readonly bytes: number;
  readonly updatedAt: number;
}

export interface MemoryEnvEntry {
  readonly key: string;
  readonly value: string;
}

const LOCAL_DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MS_PER_DAY = 24 * 60 * 60 * 1000;
const HEADING_RE = /^ {0,3}#{1,6}(?:[ \t]|$)/;
const LIST_ITEM_RE = /^ {0,3}(?:[-*+]|\d+[.)])(?:[ \t]|$)/;
const RULE_TAG_RE = /^- \[rule\] /;
const INDEX_TAG_RE = /^- \[index\] /;
const UNTIL_TAG_RE = /^- \[until (\d{4}-\d{2}-\d{2})\] /;
const ILLEGAL_PATH_CHARS_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029<>:"\\|?*]/;
const WINDOWS_RESERVED_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

export function isMemoryHeadingLine(line: string): boolean {
  return HEADING_RE.test(line);
}

export function memoryOwnerKey(owner: MemoryOwner): MemoryOwnerKey {
  return owner.kind === "pm" ? `pm:${owner.pmId}` : `role:${owner.roleId}`;
}

export function parseMemoryOwnerKey(raw: string): MemoryOwner | null {
  const pm = /^pm:([1-9]\d*)$/.exec(raw);
  if (pm !== null) return { kind: "pm", pmId: Number(pm[1]) };
  const role = /^role:([1-9]\d*)$/.exec(raw);
  if (role !== null) return { kind: "role", roleId: Number(role[1]) };
  return null;
}

export function parseLocalDay(raw: string): LocalDay | null {
  const m = LOCAL_DAY_RE.exec(raw);
  if (m === null) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  return raw as LocalDay;
}

export function localDayFromMs(ms: number): LocalDay {
  const d = new Date(ms);
  const year = String(d.getFullYear()).padStart(4, "0");
  const month = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}` as LocalDay;
}

export function diffLocalDays(from: LocalDay, to: LocalDay): number {
  const toUtc = (d: LocalDay) => Date.UTC(Number(d.slice(0, 4)), Number(d.slice(5, 7)) - 1, Number(d.slice(8, 10)));
  return Math.round((toUtc(to) - toUtc(from)) / MS_PER_DAY);
}

export function checkMemoryPathSegment(seg: string): string | null {
  if (seg === "" || seg !== seg.trim()) return "Path segments can't be empty or padded with spaces";
  if (ILLEGAL_PATH_CHARS_RE.test(seg)) {
    return 'Path can\'t contain < > : " \\ | ? * or control characters';
  }
  if ([...seg].length > MAX_PM_MEMORY_FILE_NAME_CHARS) {
    return `Each path segment must be ${MAX_PM_MEMORY_FILE_NAME_CHARS} characters or fewer`;
  }
  if (seg === "." || seg === ".." || seg.includes("..")) return "File path can't contain ..";
  if (seg.startsWith(".")) return "Path segments can't start with a dot";
  if (seg.endsWith(".")) return "Path segments can't end with a dot";
  if (WINDOWS_RESERVED_NAME_RE.test(seg)) return "Path segments can't use reserved device names";
  if (isSecretFileName(seg)) return "Secret files are not allowed in memory directories";
  return null;
}

export function checkMemoryFilePath(
  raw: string,
  options?: { readonly ownerKind?: MemoryOwner["kind"] },
): string | null {
  if (raw.trim() === "") return "Enter a relative file path";
  if (raw !== raw.trim()) return "File path can't start or end with spaces";
  if (ILLEGAL_PATH_CHARS_RE.test(raw)) {
    return 'Path can\'t contain < > : " \\ | ? * or control characters';
  }
  if (raw.startsWith("/") || raw.endsWith("/")) return "File path can't start or end with /";
  const segments = raw.split("/");
  if (segments.length > MEMORY_TREE_MAX_DEPTH) {
    return `File path depth can be at most ${MEMORY_TREE_MAX_DEPTH} segments`;
  }
  for (const seg of segments) {
    const err = checkMemoryPathSegment(seg);
    if (err !== null) return err;
  }
  if (segments.length === 1 && segments[0]!.toLowerCase() === PM_MEMORY_INDEX_FILE.toLowerCase()) {
    return `${PM_MEMORY_INDEX_FILE} is managed as resident memory`;
  }
  if (options?.ownerKind === "role" && segments[0]!.toLowerCase() === MEMORY_SHARED_DIR) {
    return "shared/ is reserved for project shared files in PM memory";
  }
  return null;
}

export function sharedTreePathOf(sharedRelPath: string): string {
  return `${MEMORY_SHARED_DIR}/${sharedRelPath}`;
}

export function sharedRelPathFromTreePath(treePath: string): string | null {
  const prefix = `${MEMORY_SHARED_DIR}/`;
  return treePath.startsWith(prefix) ? treePath.slice(prefix.length) : null;
}

export function checkSharedMemoryRefPath(relPath: string): string | null {
  if (relPath.trim() === "") return "Enter a relative file path";
  if (relPath !== relPath.trim()) return "File path can't start or end with spaces";
  if (relPath.startsWith("/") || relPath.endsWith("/")) return "File path can't start or end with /";
  return checkMemoryFilePath(sharedTreePathOf(relPath));
}

function parseEntryTag(line: string): MemoryTag | null {
  if (RULE_TAG_RE.test(line)) return { kind: "rule" };
  if (INDEX_TAG_RE.test(line)) return { kind: "index" };
  const until = UNTIL_TAG_RE.exec(line);
  if (until !== null) {
    const day = parseLocalDay(until[1]!);
    if (day !== null) return { kind: "until", day };
  }
  return null;
}

export function parseMemory(resident: string): ParsedMemory {
  if (resident === "") return { entries: [], looseLines: [], looseBytes: 0 };
  const rawLines = resident.split("\n");
  const entries: MemoryEntry[] = [];
  const looseLines: MemoryLooseLine[] = [];
  let looseBytes = 0;
  let current: { line: number; tag: MemoryTag | null; lines: string[] } | null = null;

  const flush = () => {
    if (current === null) return;
    const text = current.lines.join("\n");
    entries.push({ line: current.line, tag: current.tag, text, bytes: utf8Bytes(text) });
    current = null;
  };

  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i]!.endsWith("\r") ? rawLines[i]!.slice(0, -1) : rawLines[i]!;
    const lineNo = i + 1;
    if (line.trim() === "") {
      flush();
      continue;
    }
    if (isMemoryHeadingLine(line)) {
      flush();
      const bytes = utf8Bytes(line);
      if (bytes > MEMORY_HEADING_MAX_BYTES) {
        looseLines.push({ line: lineNo, text: line, bytes });
        looseBytes += bytes;
      }
      continue;
    }
    if (LIST_ITEM_RE.test(line)) {
      flush();
      current = { line: lineNo, tag: parseEntryTag(line), lines: [line] };
      continue;
    }
    if (current !== null) {
      current.lines.push(line);
    } else {
      const bytes = utf8Bytes(line);
      looseLines.push({ line: lineNo, text: line, bytes });
      looseBytes += bytes;
    }
  }
  flush();
  return { entries, looseLines, looseBytes };
}

export function filterExpiredUntilEntries(resident: string, today: LocalDay = localDayFromMs(Date.now())): string {
  if (resident === "") return "";
  const rawLines = resident.split("\n");
  const kept: string[] = [];
  let skipping = false;
  let dropped = false;

  for (const raw of rawLines) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (line.trim() === "") {
      skipping = false;
      if (kept.length > 0 && kept.at(-1) !== "") kept.push("");
      continue;
    }
    if (isMemoryHeadingLine(line)) {
      skipping = false;
      kept.push(line);
      continue;
    }
    if (LIST_ITEM_RE.test(line)) {
      const tag = parseEntryTag(line);
      if (tag?.kind === "until" && diffLocalDays(today, tag.day) < 0) {
        skipping = true;
        dropped = true;
        continue;
      }
      skipping = false;
      kept.push(line);
      continue;
    }
    if (skipping) continue;
    kept.push(line);
  }
  if (!dropped) return resident;
  while (kept.length > 0 && kept.at(-1) === "") kept.pop();
  return kept.join("\n");
}
