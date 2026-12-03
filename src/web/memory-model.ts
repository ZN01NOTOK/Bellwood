import type { QueryClient } from "@tanstack/react-query";
import { LRUCache } from "lru-cache";
import {
  MEMORY_HEADING_MAX_BYTES,
  MEMORY_PM_TREE_MAX_BYTES,
  MEMORY_RESIDENT_MAX_BYTES,
  MEMORY_ROLE_TREE_MAX_BYTES,
  MEMORY_RULES,
  PM_MEMORY_SOFT_WARN_RATIO,
  auditMemory,
  formatMemoryBytes,
  isMemoryFileIndexed,
  isMemoryHeadingLine,
  memoryOwnerKey,
  type LocalDay,
  type MemoryAudit,
  type MemoryFileDetail,
  type MemoryFinding,
  type MemoryOwner,
  type MemoryTreeItem,
  type MemoryTreeResponse,
} from "../shared/index.ts";
import { MEMORY_AUDIT_CACHE_MAX, MEMORY_TREE_AUDIT_CACHE_MAX } from "./limits.ts";
import { queryGenerationOf, type QueryGeneration } from "./query-client.ts";

export type MemoryMeterTone = "normal" | "high" | "over";

export interface MemoryMeter {
  readonly bytes: number;
  readonly limit: number;
  readonly ratio: number;
  readonly percent: number;
  readonly tone: MemoryMeterTone;
  readonly label: string;
}

export interface MemoryFindingItem {
  readonly key: string;
  readonly finding: MemoryFinding;
  readonly text: string;
  readonly line: number | null;
  readonly blocksAgentWrite: boolean;
}

export interface MemoryAuditView {
  readonly audit: MemoryAudit;
  readonly meter: MemoryMeter;
  readonly blockingCount: number;
  readonly warningCount: number;
  readonly items: readonly MemoryFindingItem[];
}

export type MemoryFileCollision =
  | { readonly kind: "file"; readonly path: string }
  | { readonly kind: "folder"; readonly path: string }
  | { readonly kind: "parent_file"; readonly path: string };

export interface MemoryTreeRow {
  readonly path: string;
  readonly name: string;
  readonly depth: number;
  readonly isDir: boolean;
  readonly bytes: number;
  readonly updatedAt: number;
  readonly indexed: boolean;
}

interface TreeSkeletonRow {
  readonly path: string;
  readonly name: string;
  readonly depth: number;
  readonly isDir: boolean;
  readonly bytes: number;
  readonly updatedAt: number;
}

interface TreeCacheEntry {
  readonly skeleton: readonly TreeSkeletonRow[];
  mask: string;
  rows: readonly MemoryTreeRow[];
}

const treeRowCache = new WeakMap<readonly MemoryTreeItem[], TreeCacheEntry>();
const treeAuditCache = new WeakMap<readonly MemoryTreeItem[], LRUCache<string, MemoryAuditView>>();
const nullTreeAuditCache = new LRUCache<string, MemoryAuditView>({ max: MEMORY_AUDIT_CACHE_MAX });

export function memoryOwnerTreeLimit(owner: MemoryOwner): number {
  return owner.kind === "pm" ? MEMORY_PM_TREE_MAX_BYTES : MEMORY_ROLE_TREE_MAX_BYTES;
}

export function memoryMeterOf(bytes: number, limit = MEMORY_RESIDENT_MAX_BYTES): MemoryMeter {
  const ratio = limit > 0 ? bytes / limit : 0;
  const percent = Math.min(100, Math.max(0, Math.round(ratio * 100)));
  const tone: MemoryMeterTone = bytes > limit ? "over" : ratio >= PM_MEMORY_SOFT_WARN_RATIO ? "high" : "normal";
  return {
    bytes,
    limit,
    ratio,
    percent,
    tone,
    label: `${formatMemoryBytes(bytes, "en")} of ${formatMemoryBytes(limit, "en")}`,
  };
}

function lineTextAt(text: string, line: number): string {
  const { start, end } = lineRangeInText(text, line);
  const raw = text.slice(start, end);
  return raw.endsWith("\r") ? raw.slice(0, -1) : raw;
}

export function formatWebMemoryFinding(finding: MemoryFinding, resident?: string): string {
  switch (finding.kind) {
    case "resident_over_budget":
      return `Total ${formatMemoryBytes(finding.bytes, "en")} exceeds the ${formatMemoryBytes(finding.limit, "en")} limit`;
    case "loose_text":
      if (resident !== undefined && isMemoryHeadingLine(lineTextAt(resident, finding.line))) {
        return `Line ${finding.line}: heading is ${formatMemoryBytes(finding.bytes, "en")} (limit ${MEMORY_HEADING_MAX_BYTES} B); shorten it`;
      }
      return `Line ${finding.line}: start with - [rule], - [index], or - [until YYYY-MM-DD]`;
    case "entry_too_long":
      return `Line ${finding.line}: ${formatMemoryBytes(finding.bytes, "en")} (limit ${formatMemoryBytes(finding.limit, "en")}); shorten or move detail to a memory file`;
    case "entry_untagged":
      return `Line ${finding.line}: start with [rule], [index], or [until YYYY-MM-DD]`;
    case "until_bad_date":
      return `Line ${finding.line}: invalid date [until ${finding.raw}]; use YYYY-MM-DD`;
    case "until_too_far":
      return `Line ${finding.line}: [until ${finding.day}] is over ${finding.limit} days away; shorten or use [rule]`;
    case "until_expired":
      return `Line ${finding.line}: [until ${finding.day}] expired; update the date or remove it`;
    case "file_not_indexed":
      return `${finding.path} is not indexed; add an [index] line or delete it`;
    case "file_too_large":
      return `${finding.path} is ${formatMemoryBytes(finding.bytes, "en")} (limit ${formatMemoryBytes(finding.limit, "en")}); split or trim it`;
    case "tree_over_budget":
      return `Memory files total ${formatMemoryBytes(finding.bytes, "en")} (limit ${formatMemoryBytes(finding.limit, "en")}); trim or remove stale files`;
    case "tree_over_count":
      return `Memory folder has ${finding.count} files (limit ${finding.limit}); merge or remove unused files`;
  }
}

export function lineRangeInText(text: string, line: number): { start: number; end: number } {
  if (line <= 1) {
    const nl = text.indexOf("\n");
    return { start: 0, end: nl === -1 ? text.length : nl };
  }
  let current = 1;
  let pos = 0;
  while (current < line && pos < text.length) {
    const nl = text.indexOf("\n", pos);
    if (nl === -1) return { start: text.length, end: text.length };
    pos = nl + 1;
    current++;
  }
  const nl = text.indexOf("\n", pos);
  return { start: pos, end: nl === -1 ? text.length : nl };
}

export function memoryFilePathCollision(path: string, rows: readonly MemoryTreeRow[]): MemoryFileCollision | null {
  if (path === "") return null;
  for (const row of rows) {
    if (!row.isDir && row.path === path) return { kind: "file", path: row.path };
  }
  for (const row of rows) {
    if (row.isDir && row.path === path) return { kind: "folder", path: row.path };
    if (row.path.startsWith(`${path}/`)) return { kind: "folder", path };
    if (!row.isDir && path.startsWith(`${row.path}/`)) return { kind: "parent_file", path: row.path };
  }
  return null;
}

export function findingItemOf(finding: MemoryFinding, index: number, resident?: string): MemoryFindingItem {
  const line = "line" in finding ? finding.line : null;
  const suffix = line !== null ? String(line) : "path" in finding ? finding.path : String(index);
  return {
    key: `${finding.kind}:${suffix}:${index}`,
    finding,
    text: formatWebMemoryFinding(finding, resident),
    line,
    blocksAgentWrite: MEMORY_RULES[finding.kind].blocksAgentWrite,
  };
}

function buildAuditView(
  ownerKind: MemoryOwner["kind"],
  resident: string,
  tree: readonly MemoryTreeItem[] | null,
  today: LocalDay,
): MemoryAuditView {
  const audit = auditMemory({ owner: ownerKind, resident, tree, today });
  const items = audit.findings.map((finding, index) => findingItemOf(finding, index, resident));
  let blockingCount = 0;
  for (const item of items) {
    if (item.blocksAgentWrite) blockingCount++;
  }
  return {
    audit,
    meter: memoryMeterOf(audit.residentBytes, MEMORY_RESIDENT_MAX_BYTES),
    blockingCount,
    warningCount: items.length - blockingCount,
    items,
  };
}

export function memoryAuditViewOf(
  ownerKind: MemoryOwner["kind"],
  resident: string,
  tree: readonly MemoryTreeItem[] | null,
  today: LocalDay,
): MemoryAuditView {
  const key = `${ownerKind}\u0000${today}\u0000${resident}`;
  if (tree === null) {
    const cached = nullTreeAuditCache.get(key);
    if (cached !== undefined) return cached;
    const computed = buildAuditView(ownerKind, resident, null, today);
    nullTreeAuditCache.set(key, computed);
    return computed;
  }
  let perTree = treeAuditCache.get(tree);
  if (perTree === undefined) {
    perTree = new LRUCache<string, MemoryAuditView>({ max: MEMORY_TREE_AUDIT_CACHE_MAX });
    treeAuditCache.set(tree, perTree);
  }
  const cached = perTree.get(key);
  if (cached !== undefined) return cached;
  const computed = buildAuditView(ownerKind, resident, tree, today);
  perTree.set(key, computed);
  return computed;
}

function compareTreeNodes(a: { isDir: boolean; name: string }, b: { isDir: boolean; name: string }): number {
  if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
  const cmp = a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
  if (cmp !== 0) return cmp;
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

function buildTreeSkeleton(items: readonly MemoryTreeItem[]): readonly TreeSkeletonRow[] {
  const byPath = new Map<string, { path: string; name: string; isDir: boolean; bytes: number; updatedAt: number }>();
  for (const item of items) {
    if (item.isDir) continue;
    const segments = item.path.split("/").filter((seg) => seg !== "");
    if (segments.length === 0) continue;
    for (let i = 0; i < segments.length - 1; i++) {
      const dirPath = segments.slice(0, i + 1).join("/");
      if (!byPath.has(dirPath)) {
        byPath.set(dirPath, { path: dirPath, name: segments[i]!, isDir: true, bytes: 0, updatedAt: item.updatedAt ?? 0 });
      }
    }
    byPath.set(item.path, {
      path: item.path,
      name: segments.at(-1)!,
      isDir: false,
      bytes: item.bytes,
      updatedAt: item.updatedAt ?? 0,
    });
  }
  const childrenByParent = new Map<string, Array<{ path: string; name: string; isDir: boolean; bytes: number; updatedAt: number }>>();
  for (const node of byPath.values()) {
    const slash = node.path.lastIndexOf("/");
    const parent = slash === -1 ? "" : node.path.slice(0, slash);
    let siblings = childrenByParent.get(parent);
    if (siblings === undefined) {
      siblings = [];
      childrenByParent.set(parent, siblings);
    }
    siblings.push(node);
  }
  for (const siblings of childrenByParent.values()) siblings.sort(compareTreeNodes);

  const out: TreeSkeletonRow[] = [];
  const visit = (parent: string, depth: number) => {
    const siblings = childrenByParent.get(parent);
    if (siblings === undefined) return;
    for (const node of siblings) {
      out.push({ path: node.path, name: node.name, depth, isDir: node.isDir, bytes: node.bytes, updatedAt: node.updatedAt });
      if (node.isDir) visit(node.path, depth + 1);
    }
  };
  visit("", 0);
  return out;
}

export function memoryTreeNodesOf(items: readonly MemoryTreeItem[], resident: string): readonly MemoryTreeRow[] {
  let entry = treeRowCache.get(items);
  if (entry === undefined) {
    const skeleton = buildTreeSkeleton(items);
    const mask = skeleton.map((row) => (row.isDir ? "." : isMemoryFileIndexed(resident, row.path) ? "1" : "0")).join("");
    const rows: MemoryTreeRow[] = skeleton.map((row, idx) => ({
      ...row,
      indexed: !row.isDir && mask[idx] === "1",
    }));
    entry = { skeleton, mask, rows };
    treeRowCache.set(items, entry);
    return rows;
  }
  const nextMask = entry.skeleton.map((row) => (row.isDir ? "." : isMemoryFileIndexed(resident, row.path) ? "1" : "0")).join("");
  if (nextMask === entry.mask) return entry.rows;
  const rows: MemoryTreeRow[] = entry.skeleton.map((row, idx) => ({
    ...row,
    indexed: !row.isDir && nextMask[idx] === "1",
  }));
  entry.mask = nextMask;
  entry.rows = rows;
  return rows;
}

export const memoryTreeQueryKey = (device: string | null, owner: MemoryOwner) =>
  ["memory-tree", device ?? "", memoryOwnerKey(owner)] as const;

export const memoryFileQueryKey = (device: string | null, owner: MemoryOwner, path: string) =>
  ["memory-file", device ?? "", memoryOwnerKey(owner), path] as const;

export const memoryTreeGenId = (device: string | null, owner: MemoryOwner) =>
  `memory-tree:${device ?? ""}:${memoryOwnerKey(owner)}`;

export const memoryFileGenId = (device: string | null, owner: MemoryOwner, path: string) =>
  `memory-file:${device ?? ""}:${memoryOwnerKey(owner)}:${path}`;

function advanceMemoryGeneration(state: QueryGeneration): void {
  const next = Math.max(state.gen, state.latest) + 1;
  state.gen = next;
  state.latest = next;
}

export function upsertMemoryTreeItem(
  prev: MemoryTreeResponse | undefined,
  file: MemoryFileDetail,
  totalBytes: number,
): MemoryTreeResponse {
  const byPath = new Map<string, MemoryTreeItem>();
  for (const item of prev?.items ?? []) byPath.set(item.path, item);
  const segments = file.path.split("/");
  for (let i = 0; i < segments.length - 1; i++) {
    const dirPath = segments.slice(0, i + 1).join("/");
    if (!byPath.has(dirPath)) {
      byPath.set(dirPath, { path: dirPath, bytes: 0, isDir: true, updatedAt: file.updatedAt });
    }
  }
  byPath.set(file.path, { path: file.path, bytes: file.bytes, isDir: false, updatedAt: file.updatedAt });
  const items = [...byPath.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { items, totalBytes };
}

export function removeMemoryTreeItem(
  prev: MemoryTreeResponse | undefined,
  path: string,
): MemoryTreeResponse | undefined {
  if (prev === undefined) return prev;
  const remaining = prev.items.filter((item) => item.path !== path);
  const pruned = remaining.filter((item) => {
    if (!item.isDir) return true;
    const prefix = `${item.path}/`;
    return remaining.some((other) => !other.isDir && other.path.startsWith(prefix));
  });
  const totalBytes = pruned.reduce((sum, item) => (item.isDir ? sum : sum + item.bytes), 0);
  return { items: pruned, totalBytes };
}

export function commitMemoryFileWrite(
  qc: QueryClient,
  device: string | null,
  owner: MemoryOwner,
  file: MemoryFileDetail,
  totalBytes: number,
): void {
  advanceMemoryGeneration(queryGenerationOf(qc, memoryFileGenId(device, owner, file.path)));
  advanceMemoryGeneration(queryGenerationOf(qc, memoryTreeGenId(device, owner)));
  qc.setQueryData<MemoryFileDetail>(memoryFileQueryKey(device, owner, file.path), file);
  qc.setQueryData<MemoryTreeResponse>(memoryTreeQueryKey(device, owner), (prev) =>
    upsertMemoryTreeItem(prev, file, totalBytes),
  );
}

export function commitMemoryFileDelete(
  qc: QueryClient,
  device: string | null,
  owner: MemoryOwner,
  path: string,
): void {
  advanceMemoryGeneration(queryGenerationOf(qc, memoryFileGenId(device, owner, path)));
  advanceMemoryGeneration(queryGenerationOf(qc, memoryTreeGenId(device, owner)));
  qc.removeQueries({ queryKey: memoryFileQueryKey(device, owner, path), exact: true });
  qc.setQueryData<MemoryTreeResponse>(memoryTreeQueryKey(device, owner), (prev) =>
    removeMemoryTreeItem(prev, path),
  );
}
