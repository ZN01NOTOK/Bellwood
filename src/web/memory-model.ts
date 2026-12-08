import type { QueryClient } from "@tanstack/react-query";
import { LRUCache } from "lru-cache";
import {
  MEMORY_HEADING_MAX_BYTES,
  MEMORY_PM_TREE_MAX_BYTES,
  MEMORY_RESIDENT_MAX_BYTES,
  MEMORY_ROLE_TREE_MAX_BYTES,
  MEMORY_RULES,
  MEMORY_SHARED_REF_PREFIX,
  PM_MEMORY_SOFT_WARN_RATIO,
  auditMemory,
  extractSharedMemoryRefs,
  formatMemoryBytes,
  groupMemoryFindings,
  isMemoryFileIndexed,
  isMemoryHeadingLine,
  memoryOwnerKey,
  sharedRelPathFromTreePath,
  toNfc,
  type LocalDay,
  type MemoryAudit,
  type MemoryFileDetail,
  type MemoryFinding,
  type MemoryFindingGroup,
  type MemoryFindingKind,
  type MemoryOwner,
  type MemorySharedFileInfo,
  type MemoryTreeItem,
  type MemoryTreeResponse,
} from "../shared/index.ts";
import { MEMORY_AUDIT_CACHE_MAX, MEMORY_TREE_AUDIT_CACHE_MAX } from "./limits.ts";
import { queryGenerationOf, type QueryGeneration } from "./query-client.ts";

export const MEMORY_PLACEHOLDER = [
  "- [rule] Always verify changes before finishing.",
  "- [index] Read guide.md only when changing X (skip for routine edits).",
  "- [until 2026-12-31] Temporary migration constraint.",
].join("\n");

const INDEX_TRIGGER_PLACEHOLDER = "<specific task>";

export function appendMemoryIndexEntry(
  currentText: string,
  relPath: string,
): { readonly text: string; readonly selectionStart: number; readonly selectionEnd: number } {
  const formattedPath = /\s/.test(relPath) ? `\`${relPath}\`` : relPath;
  const line = `- [index] Read ${formattedPath} only when ${INDEX_TRIGGER_PLACEHOLDER} (skip for routine edits).`;
  const prefix = currentText === "" ? "" : currentText.endsWith("\n") ? currentText : `${currentText}\n`;
  const selectionStart = prefix.length + line.indexOf(INDEX_TRIGGER_PLACEHOLDER);
  return {
    text: `${prefix}${line}`,
    selectionStart,
    selectionEnd: selectionStart + INDEX_TRIGGER_PLACEHOLDER.length,
  };
}

export type MemoryMeterTone = "normal" | "high" | "over";

export interface MemoryMeter {
  readonly bytes: number;
  readonly limit: number;
  readonly ratio: number;
  readonly percent: number;
  readonly tone: MemoryMeterTone;
  readonly label: string;
}

export interface MemoryFindingDetailItem {
  readonly key: string;
  readonly finding: MemoryFinding;
  readonly label: string;
  readonly line: number | null;
}

export interface MemoryFindingGroupView {
  readonly kind: MemoryFindingKind;
  readonly blocksAgentWrite: boolean;
  readonly label: string;
  readonly hint: string | null;
  readonly count: number;
  readonly expandable: boolean;
  readonly items: readonly MemoryFindingDetailItem[];
}

export interface MemoryAuditView {
  readonly audit: MemoryAudit;
  readonly meter: MemoryMeter;
  readonly blockingCount: number;
  readonly warningCount: number;
  readonly groups: readonly MemoryFindingGroupView[];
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
  readonly sharedRoleRefCount: number;
}

export interface MemoryAuditSharedContext {
  readonly sharedFiles?: readonly string[] | null;
  readonly externallyIndexedPaths?: readonly string[] | null;
}

export interface RoleSharedRefRow {
  readonly path: string;
  readonly ref: string;
  readonly status: "valid" | "missing" | "loading";
  readonly bytes: number | null;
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
  readonly sharedPathsDesc: readonly string[];
  mask: string;
  rows: readonly MemoryTreeRow[];
}

export const EMPTY_SHARED_REFS: readonly RoleSharedRefRow[] = [];
const treeRowCache = new WeakMap<readonly MemoryTreeItem[], TreeCacheEntry>();
const treeAuditCache = new WeakMap<readonly MemoryTreeItem[], LRUCache<string, MemoryAuditView>>();
const nullTreeAuditCache = new LRUCache<string, MemoryAuditView>({ max: MEMORY_AUDIT_CACHE_MAX });
const roleSharedRefsCache = new WeakMap<readonly MemorySharedFileInfo[], LRUCache<string, readonly RoleSharedRefRow[]>>();
const loadingSharedRefsCache = new LRUCache<string, readonly RoleSharedRefRow[]>({ max: MEMORY_AUDIT_CACHE_MAX });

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
    case "index_missing_file": {
      const isShared = finding.path.startsWith(MEMORY_SHARED_REF_PREFIX);
      return `Line ${finding.line}: ${finding.path} does not exist in ${isShared ? "shared/" : "memory"} files; fix the path or remove the link`;
    }
    case "index_multi_file":
      return `Line ${finding.line}: lists ${finding.count} files in one [index] entry; split into one file per entry`;
    case "index_vague_trigger":
      return `Line ${finding.line}: clarify when to read this [index] file (use "only when ..." and an optional skip)`;
    case "file_not_indexed":
      return `${finding.path} is not indexed; add a - [index] line describing when to read it, or delete it`;
    case "file_too_large":
      return `${finding.path} is ${formatMemoryBytes(finding.bytes, "en")} (limit ${formatMemoryBytes(finding.limit, "en")}); split or trim it`;
    case "tree_over_budget":
      return `Memory files total ${formatMemoryBytes(finding.bytes, "en")} (limit ${formatMemoryBytes(finding.limit, "en")}); trim or remove stale files`;
    case "tree_over_count":
      return `Memory folder has ${finding.count} files (limit ${finding.limit}); merge or remove unused files`;
    case "shared_file_drift":
      return finding.reason === "diverged"
        ? `${finding.path} differs across ${finding.owners.join(", ")}; consolidate into shared/${finding.path} and cite shared:${finding.path}`
        : `${finding.path} (${formatMemoryBytes(finding.bytes, "en")}) is duplicated across ${finding.owners.join(", ")}; move to shared/${finding.path} and cite shared:${finding.path}`;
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

function formatWebFindingDetail(finding: MemoryFinding, resident?: string): string {
  switch (finding.kind) {
    case "resident_over_budget":
    case "tree_over_budget":
    case "tree_over_count":
      return formatWebMemoryFinding(finding, resident);
    case "loose_text":
      if (resident !== undefined && isMemoryHeadingLine(lineTextAt(resident, finding.line))) {
        return `Line ${finding.line}: heading ${formatMemoryBytes(finding.bytes, "en")} (limit ${MEMORY_HEADING_MAX_BYTES} B)`;
      }
      return `Line ${finding.line}: text outside an entry`;
    case "entry_too_long":
      return `Line ${finding.line}: ${formatMemoryBytes(finding.bytes, "en")} (limit ${formatMemoryBytes(finding.limit, "en")})`;
    case "entry_untagged":
      return `Line ${finding.line}`;
    case "until_bad_date":
      return finding.raw === "" ? `Line ${finding.line}: [until]` : `Line ${finding.line}: [until ${finding.raw}]`;
    case "until_too_far":
    case "until_expired":
      return `Line ${finding.line}: [until ${finding.day}]`;
    case "index_missing_file":
      return `Line ${finding.line}: ${finding.path}`;
    case "index_multi_file":
      return `Line ${finding.line}: ${finding.count} files`;
    case "index_vague_trigger":
      return `Line ${finding.line}`;
    case "file_not_indexed":
      return finding.path;
    case "file_too_large":
      return `${finding.path} (${formatMemoryBytes(finding.bytes, "en")})`;
    case "shared_file_drift":
      return `${finding.path} (${finding.reason === "diverged" ? "differs" : formatMemoryBytes(finding.bytes, "en")}: ${finding.owners.join(", ")})`;
  }
}

function groupLabelAndHint(group: MemoryFindingGroup, resident?: string): { label: string; hint: string | null } {
  switch (group.kind) {
    case "resident_over_budget":
    case "tree_over_budget":
    case "tree_over_count":
      return { label: formatWebMemoryFinding(group.findings[0]!, resident), hint: null };
    case "loose_text":
      return {
        label: "Text outside entries",
        hint: `Start entries with - [rule], - [index], or - [until YYYY-MM-DD], and keep headings within ${MEMORY_HEADING_MAX_BYTES} B.`,
      };
    case "entry_too_long":
      return {
        label: `Entries over ${formatMemoryBytes(group.findings[0]!.limit, "en")}`,
        hint: "Keep only the rule here and move detail to a memory file behind - [index].",
      };
    case "entry_untagged":
      return {
        label: "Missing leading tags",
        hint: "Start each entry with [rule], [index], or [until YYYY-MM-DD].",
      };
    case "until_bad_date":
      return {
        label: "Invalid [until] dates",
        hint: "Use a valid YYYY-MM-DD date.",
      };
    case "until_too_far":
      return {
        label: `[until] dates over ${group.findings[0]!.limit} days`,
        hint: `Shorten to within ${group.findings[0]!.limit} days or change durable rules to [rule].`,
      };
    case "until_expired":
      return {
        label: "Expired [until] entries",
        hint: "Update the date if still true, or remove the entry.",
      };
    case "index_missing_file":
      return {
        label: "Broken [index] links",
        hint: "Fix the file path, create the file, or remove the broken [index] entry.",
      };
    case "index_multi_file":
      return {
        label: "[index] entries with multiple files",
        hint: "Keep one file per [index] entry so unrelated files are not read together.",
      };
    case "index_vague_trigger":
      return {
        label: "Vague [index] triggers",
        hint: 'Specify when to read each file (for example, "Read guide.md only when changing X (skip for routine edits)").',
      };
    case "file_not_indexed":
      return {
        label: "Unindexed memory files",
        hint: "Add a - [index] line describing when to read the file, or delete it.",
      };
    case "file_too_large":
      return {
        label: `Memory files over ${formatMemoryBytes(group.findings[0]!.limit, "en")}`,
        hint: "Split or trim these files.",
      };
    case "shared_file_drift":
      return {
        label: "Duplicated or drifted files across roles",
        hint: "Move shared references to shared/ and cite them as shared:<file> in role memory.",
      };
  }
}

export function buildWebMemoryFindingGroups(
  findings: readonly MemoryFinding[],
  resident?: string,
): readonly MemoryFindingGroupView[] {
  return groupMemoryFindings(findings).map((group) => {
    const expandable = group.findings.length > 1;
    if (!expandable) {
      const single = group.findings[0]!;
      const label = formatWebMemoryFinding(single, resident);
      const line = "line" in single ? single.line : null;
      const suffix = line !== null ? String(line) : "path" in single ? single.path : "0";
      return {
        kind: group.kind,
        blocksAgentWrite: group.blocksAgentWrite,
        label,
        hint: null,
        count: 1,
        expandable: false,
        items: [{ key: `${single.kind}:${suffix}:0`, finding: single, label, line }],
      };
    }
    const { label, hint } = groupLabelAndHint(group, resident);
    return {
      kind: group.kind,
      blocksAgentWrite: group.blocksAgentWrite,
      label,
      hint,
      count: group.findings.length,
      expandable: true,
      items: group.findings.map((finding, index) => {
        const line = "line" in finding ? finding.line : null;
        const suffix = line !== null ? String(line) : "path" in finding ? finding.path : String(index);
        return {
          key: `${finding.kind}:${suffix}:${index}`,
          finding,
          label: formatWebFindingDetail(finding, resident),
          line,
        };
      }),
    };
  });
}

export function mergeWebMemoryFindings(
  auditView: MemoryAuditView,
  ownerKind: MemoryOwner["kind"],
  text: string,
  hasTreeData: boolean,
  dirty: boolean,
  initialFindings: readonly MemoryFinding[] | undefined,
): { readonly findingGroups: readonly MemoryFindingGroupView[]; readonly warningCount: number } {
  if (!initialFindings || initialFindings.length === 0) {
    return { findingGroups: auditView.groups, warningCount: auditView.warningCount };
  }
  const extra =
    !hasTreeData && !dirty
      ? initialFindings.filter((f) => MEMORY_RULES[f.kind].scope === "tree")
      : ownerKind === "pm"
        ? initialFindings.filter((f) => f.kind === "shared_file_drift")
        : [];
  if (extra.length === 0) {
    return { findingGroups: auditView.groups, warningCount: auditView.warningCount };
  }
  return {
    findingGroups: buildWebMemoryFindingGroups([...auditView.audit.findings, ...extra], text),
    warningCount: auditView.warningCount + extra.length,
  };
}

function buildAuditView(
  ownerKind: MemoryOwner["kind"],
  resident: string,
  tree: readonly MemoryTreeItem[] | null,
  today: LocalDay,
  sharedContext?: MemoryAuditSharedContext,
): MemoryAuditView {
  const audit = auditMemory({
    owner: ownerKind,
    resident,
    tree,
    today,
    ...(sharedContext?.sharedFiles !== undefined ? { sharedFiles: sharedContext.sharedFiles } : {}),
    ...(sharedContext?.externallyIndexedPaths !== undefined
      ? { externallyIndexedPaths: sharedContext.externallyIndexedPaths }
      : {}),
  });
  const groups = buildWebMemoryFindingGroups(audit.findings, resident);
  let blockingCount = 0;
  for (const group of groups) {
    if (group.blocksAgentWrite) blockingCount += group.count;
  }
  return {
    audit,
    meter: memoryMeterOf(audit.residentBytes, MEMORY_RESIDENT_MAX_BYTES),
    blockingCount,
    warningCount: audit.findings.length - blockingCount,
    groups,
  };
}

export function memoryAuditViewOf(
  ownerKind: MemoryOwner["kind"],
  resident: string,
  tree: readonly MemoryTreeItem[] | null,
  today: LocalDay,
  sharedContext?: MemoryAuditSharedContext,
): MemoryAuditView {
  const sharedFilesKey =
    sharedContext?.sharedFiles == null ? "-" : `=${sharedContext.sharedFiles.join("\u0001")}`;
  const externalKey =
    sharedContext?.externallyIndexedPaths == null ? "-" : `=${sharedContext.externallyIndexedPaths.join("\u0001")}`;
  const key = `${ownerKind}\u0000${today}\u0000${sharedFilesKey}\u0000${externalKey}\u0000${resident}`;
  if (tree === null) {
    const cached = nullTreeAuditCache.get(key);
    if (cached !== undefined) return cached;
    const computed = buildAuditView(ownerKind, resident, null, today, sharedContext);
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
  const computed = buildAuditView(ownerKind, resident, tree, today, sharedContext);
  perTree.set(key, computed);
  return computed;
}

export function roleSharedRefsOf(
  resident: string,
  sharedFiles: readonly MemorySharedFileInfo[] | undefined,
): readonly RoleSharedRefRow[] {
  if (!resident.includes(MEMORY_SHARED_REF_PREFIX)) return EMPTY_SHARED_REFS;
  if (sharedFiles === undefined) {
    const cached = loadingSharedRefsCache.get(resident);
    if (cached !== undefined) return cached;
    const refs = extractSharedMemoryRefs(resident, null);
    const rows: readonly RoleSharedRefRow[] =
      refs.length === 0
        ? EMPTY_SHARED_REFS
        : refs.map((path) => ({
            path,
            ref: `${MEMORY_SHARED_REF_PREFIX}${path}`,
            status: "loading",
            bytes: null,
          }));
    loadingSharedRefsCache.set(resident, rows);
    return rows;
  }
  let perShared = roleSharedRefsCache.get(sharedFiles);
  if (perShared === undefined) {
    perShared = new LRUCache<string, readonly RoleSharedRefRow[]>({ max: MEMORY_TREE_AUDIT_CACHE_MAX });
    roleSharedRefsCache.set(sharedFiles, perShared);
  }
  const cached = perShared.get(resident);
  if (cached !== undefined) return cached;
  const byNfc = new Map<string, number>();
  for (const file of sharedFiles) {
    const nfc = toNfc(file.path);
    if (!byNfc.has(nfc)) byNfc.set(nfc, file.bytes);
  }
  const knownDesc = [...byNfc.keys()].sort((a, b) => b.length - a.length || (a < b ? -1 : a > b ? 1 : 0));
  const refs = extractSharedMemoryRefs(resident, knownDesc);
  const rows: readonly RoleSharedRefRow[] =
    refs.length === 0
      ? EMPTY_SHARED_REFS
      : refs.map((path) => {
          const bytes = byNfc.get(path);
          return bytes !== undefined
            ? { path, ref: `${MEMORY_SHARED_REF_PREFIX}${path}`, status: "valid", bytes }
            : { path, ref: `${MEMORY_SHARED_REF_PREFIX}${path}`, status: "missing", bytes: null };
        });
  perShared.set(resident, rows);
  return rows;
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

function sharedPathsDescFromSkeleton(skeleton: readonly TreeSkeletonRow[]): readonly string[] {
  const out: string[] = [];
  for (const row of skeleton) {
    if (row.isDir) continue;
    const rel = sharedRelPathFromTreePath(toNfc(row.path));
    if (rel !== null) out.push(rel);
  }
  return out.sort((a, b) => b.length - a.length || (a < b ? -1 : a > b ? 1 : 0));
}

function buildTreeRowsState(
  skeleton: readonly TreeSkeletonRow[],
  sharedPathsDesc: readonly string[],
  resident: string,
  sharedRoleRefCounts?: Readonly<Record<string, number>>,
): { readonly mask: string; readonly states: ReadonlyArray<{ readonly indexed: boolean; readonly count: number }> } {
  const pmSharedRefs =
    sharedPathsDesc.length > 0 && resident.includes(MEMORY_SHARED_REF_PREFIX)
      ? new Set(extractSharedMemoryRefs(resident, sharedPathsDesc))
      : null;
  const states: Array<{ readonly indexed: boolean; readonly count: number }> = [];
  const parts: string[] = [];
  for (const row of skeleton) {
    if (row.isDir) {
      states.push({ indexed: false, count: 0 });
      parts.push(".");
      continue;
    }
    const count = sharedRoleRefCounts?.[row.path] ?? 0;
    const sharedRel = pmSharedRefs !== null ? sharedRelPathFromTreePath(toNfc(row.path)) : null;
    const indexed =
      isMemoryFileIndexed(resident, row.path) ||
      (sharedRel !== null && pmSharedRefs !== null && pmSharedRefs.has(sharedRel)) ||
      count > 0;
    states.push({ indexed, count });
    parts.push(`${indexed ? 1 : 0}:${count}`);
  }
  return { mask: parts.join(","), states };
}

export function memoryTreeNodesOf(
  items: readonly MemoryTreeItem[],
  resident: string,
  sharedRoleRefCounts?: Readonly<Record<string, number>>,
): readonly MemoryTreeRow[] {
  let entry = treeRowCache.get(items);
  if (entry === undefined) {
    const skeleton = buildTreeSkeleton(items);
    const sharedPathsDesc = sharedPathsDescFromSkeleton(skeleton);
    const { mask, states } = buildTreeRowsState(skeleton, sharedPathsDesc, resident, sharedRoleRefCounts);
    const rows: MemoryTreeRow[] = skeleton.map((row, idx) => ({
      ...row,
      indexed: states[idx]!.indexed,
      sharedRoleRefCount: states[idx]!.count,
    }));
    entry = { skeleton, sharedPathsDesc, mask, rows };
    treeRowCache.set(items, entry);
    return rows;
  }
  const { mask: nextMask, states } = buildTreeRowsState(
    entry.skeleton,
    entry.sharedPathsDesc,
    resident,
    sharedRoleRefCounts,
  );
  if (nextMask === entry.mask) return entry.rows;
  const rows: MemoryTreeRow[] = entry.skeleton.map((row, idx) => ({
    ...row,
    indexed: states[idx]!.indexed,
    sharedRoleRefCount: states[idx]!.count,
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
  return {
    items,
    totalBytes,
    ...(prev?.sharedRoleRefCounts !== undefined ? { sharedRoleRefCounts: prev.sharedRoleRefCounts } : {}),
    ...(prev?.sharedFiles !== undefined ? { sharedFiles: prev.sharedFiles } : {}),
  };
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
  let nextCounts = prev.sharedRoleRefCounts;
  if (nextCounts !== undefined && path in nextCounts) {
    const copy: Record<string, number> = {};
    for (const [k, v] of Object.entries(nextCounts)) {
      if (k !== path) copy[k] = v;
    }
    nextCounts = Object.keys(copy).length > 0 ? copy : undefined;
  }
  return {
    items: pruned,
    totalBytes,
    ...(nextCounts !== undefined ? { sharedRoleRefCounts: nextCounts } : {}),
    ...(prev.sharedFiles !== undefined ? { sharedFiles: prev.sharedFiles } : {}),
  };
}

export function invalidateMemoryTree(qc: QueryClient, device: string | null, owner: MemoryOwner): Promise<void> {
  advanceMemoryGeneration(queryGenerationOf(qc, memoryTreeGenId(device, owner)));
  return qc.invalidateQueries({ queryKey: memoryTreeQueryKey(device, owner) });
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
