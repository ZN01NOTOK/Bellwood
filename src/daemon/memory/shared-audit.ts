import {
  MEMORY_DRIFT_SCAN_MAX_FILES,
  MEMORY_SHARED_DUPLICATE_MIN_BYTES,
  PM_MEMORY_INDEX_FILE,
  WORKER_ROLES_MAX_PER_PROJECT,
  appendMemoryAuditFindings,
  auditMemory,
  extractSharedMemoryRefs,
  memoryOwnerKey,
  sharedRelPathFromTreePath,
  toNfc,
  type LocalDay,
  type MemoryAudit,
  type MemoryFinding,
  type MemoryOwner,
  type MemoryOwnerKey,
  type MemorySharedFileInfo,
  type MemoryTreeItem,
  type MemoryTreeResponse,
  type PmId,
  type ProjectId,
  type WorkerRoleId,
} from "../../shared/index.ts";
import type { Db } from "../store/index.ts";
import type { MemoryStore } from "./store.ts";

export type SharedFileDriftFinding = Extract<MemoryFinding, { readonly kind: "shared_file_drift" }>;

export interface ActiveRoleMemoryRow {
  readonly id: WorkerRoleId;
  readonly name: string;
  readonly memory: string;
}

export interface ProjectSharedContext {
  readonly pmTree: MemoryTreeItem[] | null;
  readonly pmSharedFiles: readonly MemorySharedFileInfo[];
  readonly pmSharedPaths: readonly string[] | null;
  readonly sharedRoleRefCounts: Readonly<Record<string, number>>;
  readonly externallyIndexedPaths: ReadonlySet<string>;
}

export interface RoleAuditEntry {
  readonly role: ActiveRoleMemoryRow;
  readonly tree: MemoryTreeItem[] | null;
  readonly audit: MemoryAudit;
}

export interface ProjectMemoryAudits {
  readonly sharedCtx: ProjectSharedContext;
  readonly pmAudit: MemoryAudit;
  readonly roleAudits: readonly RoleAuditEntry[];
}

export function safeMemoryTree(store: MemoryStore, owner: MemoryOwner): MemoryTreeItem[] | null {
  try {
    return store.tree(owner);
  } catch {
    return null;
  }
}

export function pmSharedFilesFromTree(pmTree: readonly MemoryTreeItem[] | null): {
  readonly files: readonly MemorySharedFileInfo[];
  readonly paths: readonly string[] | null;
  readonly nfcToActualTreePath: ReadonlyMap<string, string>;
} {
  if (pmTree === null) {
    return { files: [], paths: null, nfcToActualTreePath: new Map() };
  }
  const files: MemorySharedFileInfo[] = [];
  const nfcToActualTreePath = new Map<string, string>();
  for (const item of pmTree) {
    if (item.isDir) continue;
    const rel = sharedRelPathFromTreePath(item.path);
    if (rel === null) continue;
    const nfcRel = toNfc(rel);
    if (!nfcToActualTreePath.has(nfcRel)) {
      nfcToActualTreePath.set(nfcRel, item.path);
      files.push({ path: nfcRel, bytes: item.bytes });
    }
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { files, paths: [...nfcToActualTreePath.keys()], nfcToActualTreePath };
}

export function listActiveRolesForPm(db: Db, pmId: PmId): ActiveRoleMemoryRow[] {
  return db.all<ActiveRoleMemoryRow>(
    `SELECT r.id, r.name, r.memory
       FROM worker_roles r
       JOIN projects p ON p.id = r.project_id
      WHERE p.pm_id = ? AND p.status = 'active' AND r.archived_at IS NULL
      ORDER BY r.id ASC
      LIMIT ?`,
    pmId,
    WORKER_ROLES_MAX_PER_PROJECT,
  );
}

export function buildProjectSharedContext(
  memoryStore: MemoryStore,
  pmId: PmId,
  activeRoles: readonly ActiveRoleMemoryRow[],
  existingPmTree?: MemoryTreeItem[] | null,
): ProjectSharedContext {
  const pmTree = existingPmTree !== undefined ? existingPmTree : safeMemoryTree(memoryStore, { kind: "pm", pmId });
  const { files: pmSharedFiles, paths: pmSharedPaths, nfcToActualTreePath } = pmSharedFilesFromTree(pmTree);
  const pathsDesc =
    pmSharedPaths === null
      ? null
      : [...pmSharedPaths].sort((a, b) => b.length - a.length || (a < b ? -1 : a > b ? 1 : 0));
  const counts: Record<string, number> = {};
  const externallyIndexedPaths = new Set<string>();

  if (nfcToActualTreePath.size > 0) {
    for (const role of activeRoles) {
      for (const ref of extractSharedMemoryRefs(role.memory, pathsDesc)) {
        const actualTreePath = nfcToActualTreePath.get(ref);
        if (actualTreePath === undefined) continue;
        counts[actualTreePath] = (counts[actualTreePath] ?? 0) + 1;
        externallyIndexedPaths.add(toNfc(actualTreePath));
      }
    }
  }

  return {
    pmTree,
    pmSharedFiles,
    pmSharedPaths,
    sharedRoleRefCounts: counts,
    externallyIndexedPaths,
  };
}

interface DriftCandidate {
  readonly owner: MemoryOwner;
  readonly ownerKey: MemoryOwnerKey;
  readonly ownerLabel: string;
  readonly relPath: string;
  readonly logicalPath: string;
  readonly logicalKey: string;
  readonly bytes: number;
}

interface HashedDriftCandidate extends DriftCandidate {
  readonly sha256: string;
  readonly actualBytes: number;
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sortDriftOwners(labels: Iterable<string>): string[] {
  const unique = [...new Set(labels)];
  unique.sort((a, b) => {
    if (a === "PM" && b !== "PM") return -1;
    if (b === "PM" && a !== "PM") return 1;
    return compareCodeUnits(a, b);
  });
  return unique;
}

function chooseCanonicalDriftPath(entries: readonly HashedDriftCandidate[]): string {
  let best: HashedDriftCandidate | null = null;
  for (const entry of entries) {
    if (best === null) {
      best = entry;
      continue;
    }
    const entryIsPm = entry.owner.kind === "pm";
    const bestIsPm = best.owner.kind === "pm";
    if (entryIsPm !== bestIsPm) {
      if (entryIsPm) best = entry;
      continue;
    }
    if (
      entry.logicalPath.length < best.logicalPath.length ||
      (entry.logicalPath.length === best.logicalPath.length && compareCodeUnits(entry.logicalPath, best.logicalPath) < 0)
    ) {
      best = entry;
    }
  }
  return best!.logicalPath;
}

export function detectSharedFileDrift(
  memoryStore: MemoryStore,
  pmId: PmId,
  pmTree: readonly MemoryTreeItem[] | null,
  activeRoles: readonly ActiveRoleMemoryRow[],
  roleTrees: ReadonlyMap<WorkerRoleId, readonly MemoryTreeItem[] | null>,
): readonly SharedFileDriftFinding[] {
  const indexLower = PM_MEMORY_INDEX_FILE.toLowerCase();
  const all: DriftCandidate[] = [];

  const collect = (owner: MemoryOwner, ownerLabel: string, tree: readonly MemoryTreeItem[] | null) => {
    if (tree === null) return;
    const ownerKey = memoryOwnerKey(owner);
    for (const item of tree) {
      if (item.isDir || item.path.toLowerCase() === indexLower) continue;
      const logicalPath =
        owner.kind === "pm" ? (sharedRelPathFromTreePath(item.path) ?? item.path) : item.path;
      all.push({
        owner,
        ownerKey,
        ownerLabel,
        relPath: item.path,
        logicalPath: toNfc(logicalPath),
        logicalKey: toNfc(logicalPath).toLowerCase(),
        bytes: item.bytes,
      });
    }
  };

  collect({ kind: "pm", pmId }, "PM", pmTree);
  for (const role of activeRoles) {
    collect({ kind: "role", roleId: role.id }, role.name, roleTrees.get(role.id) ?? null);
  }
  if (all.length < 2) return [];

  const logicalOwners = new Map<string, Set<MemoryOwnerKey>>();
  const sizeOwners = new Map<number, Set<MemoryOwnerKey>>();
  for (const item of all) {
    let owners = logicalOwners.get(item.logicalKey);
    if (owners === undefined) {
      owners = new Set();
      logicalOwners.set(item.logicalKey, owners);
    }
    owners.add(item.ownerKey);
    if (item.bytes >= MEMORY_SHARED_DUPLICATE_MIN_BYTES) {
      let bySize = sizeOwners.get(item.bytes);
      if (bySize === undefined) {
        bySize = new Set();
        sizeOwners.set(item.bytes, bySize);
      }
      bySize.add(item.ownerKey);
    }
  }

  const hashed: HashedDriftCandidate[] = [];
  let hashedCount = 0;
  for (const item of all) {
    const sharedLogical = (logicalOwners.get(item.logicalKey)?.size ?? 0) >= 2;
    const sharedSize =
      item.bytes >= MEMORY_SHARED_DUPLICATE_MIN_BYTES && (sizeOwners.get(item.bytes)?.size ?? 0) >= 2;
    if (!sharedLogical && !sharedSize) continue;
    if (hashedCount >= MEMORY_DRIFT_SCAN_MAX_FILES) break;
    hashedCount++;
    const fileHash = memoryStore.hashFile(item.owner, item.relPath);
    if (fileHash === null) continue;
    hashed.push({ ...item, sha256: fileHash.sha256, actualBytes: fileHash.bytes });
  }
  if (hashed.length < 2) return [];

  const findings: SharedFileDriftFinding[] = [];
  const divergedLogicalKeys = new Set<string>();
  const byLogicalKey = new Map<string, HashedDriftCandidate[]>();
  for (const entry of hashed) {
    let list = byLogicalKey.get(entry.logicalKey);
    if (list === undefined) {
      list = [];
      byLogicalKey.set(entry.logicalKey, list);
    }
    list.push(entry);
  }
  for (const [logicalKey, group] of byLogicalKey) {
    const ownerKeys = new Set(group.map((g) => g.ownerKey));
    if (ownerKeys.size < 2) continue;
    const hashes = new Set(group.map((g) => g.sha256));
    if (hashes.size < 2) continue;
    divergedLogicalKeys.add(logicalKey);
    findings.push({
      kind: "shared_file_drift",
      path: chooseCanonicalDriftPath(group),
      reason: "diverged",
      owners: sortDriftOwners(group.map((g) => g.ownerLabel)),
      bytes: Math.max(...group.map((g) => g.actualBytes)),
    });
  }

  const bySha = new Map<string, HashedDriftCandidate[]>();
  for (const entry of hashed) {
    if (entry.actualBytes < MEMORY_SHARED_DUPLICATE_MIN_BYTES) continue;
    if (divergedLogicalKeys.has(entry.logicalKey)) continue;
    let list = bySha.get(entry.sha256);
    if (list === undefined) {
      list = [];
      bySha.set(entry.sha256, list);
    }
    list.push(entry);
  }
  for (const group of bySha.values()) {
    const ownerKeys = new Set(group.map((g) => g.ownerKey));
    if (ownerKeys.size < 2) continue;
    findings.push({
      kind: "shared_file_drift",
      path: chooseCanonicalDriftPath(group),
      reason: "duplicate",
      owners: sortDriftOwners(group.map((g) => g.ownerLabel)),
      bytes: group[0]!.actualBytes,
    });
  }

  findings.sort((a, b) => compareCodeUnits(a.path, b.path) || compareCodeUnits(a.reason, b.reason));
  return findings;
}

export function auditProjectMemories(
  db: Db,
  memoryStore: MemoryStore,
  pmId: PmId,
  pmResident: string,
  today: LocalDay,
): ProjectMemoryAudits {
  const activeRoles = listActiveRolesForPm(db, pmId);
  const sharedCtx = buildProjectSharedContext(memoryStore, pmId, activeRoles);
  const roleTrees = new Map<WorkerRoleId, MemoryTreeItem[] | null>();
  for (const role of activeRoles) {
    roleTrees.set(role.id, safeMemoryTree(memoryStore, { kind: "role", roleId: role.id }));
  }
  const driftFindings = detectSharedFileDrift(memoryStore, pmId, sharedCtx.pmTree, activeRoles, roleTrees);
  const pmBaseAudit = auditMemory({
    owner: "pm",
    resident: pmResident,
    tree: sharedCtx.pmTree,
    today,
    externallyIndexedPaths: sharedCtx.externallyIndexedPaths,
  });
  const pmAudit = appendMemoryAuditFindings(pmBaseAudit, driftFindings);
  const roleAudits: RoleAuditEntry[] = activeRoles.map((role) => {
    const tree = roleTrees.get(role.id) ?? null;
    const audit = auditMemory({
      owner: "role",
      resident: role.memory,
      tree,
      today,
      sharedFiles: sharedCtx.pmSharedPaths,
    });
    return { role, tree, audit };
  });
  return { sharedCtx, pmAudit, roleAudits };
}

export function auditPmMemoryWithRoles(
  db: Db,
  memoryStore: MemoryStore,
  pmId: PmId,
  pmResident: string,
  today: LocalDay,
): { readonly tree: MemoryTreeItem[] | null; readonly audit: MemoryAudit } {
  const activeRoles = listActiveRolesForPm(db, pmId);
  const sharedCtx = buildProjectSharedContext(memoryStore, pmId, activeRoles);
  const roleTrees = new Map<WorkerRoleId, MemoryTreeItem[] | null>();
  for (const role of activeRoles) {
    roleTrees.set(role.id, safeMemoryTree(memoryStore, { kind: "role", roleId: role.id }));
  }
  const driftFindings = detectSharedFileDrift(memoryStore, pmId, sharedCtx.pmTree, activeRoles, roleTrees);
  const pmBaseAudit = auditMemory({
    owner: "pm",
    resident: pmResident,
    tree: sharedCtx.pmTree,
    today,
    externallyIndexedPaths: sharedCtx.externallyIndexedPaths,
  });
  return { tree: sharedCtx.pmTree, audit: appendMemoryAuditFindings(pmBaseAudit, driftFindings) };
}

export function pmSharedPathsForProject(
  db: Db,
  memoryStore: MemoryStore,
  projectId: ProjectId,
): readonly string[] | null {
  const row = db.get<{ pm_id: PmId }>("SELECT pm_id FROM projects WHERE id = ?", projectId);
  if (row === undefined) return null;
  const pmTree = safeMemoryTree(memoryStore, { kind: "pm", pmId: row.pm_id });
  return pmSharedFilesFromTree(pmTree).paths;
}

export function buildMemoryTreeResponse(
  db: Db,
  memoryStore: MemoryStore,
  owner: MemoryOwner,
): MemoryTreeResponse {
  const items = memoryStore.tree(owner);
  const totalBytes = items.reduce((sum, item) => (item.isDir ? sum : sum + item.bytes), 0);
  if (owner.kind === "pm") {
    const activeRoles = listActiveRolesForPm(db, owner.pmId);
    const ctx = buildProjectSharedContext(memoryStore, owner.pmId, activeRoles, items);
    return Object.keys(ctx.sharedRoleRefCounts).length > 0
      ? { items, totalBytes, sharedRoleRefCounts: ctx.sharedRoleRefCounts }
      : { items, totalBytes };
  }
  const row = db.get<{ pm_id: PmId }>(
    "SELECT p.pm_id FROM worker_roles r JOIN projects p ON p.id = r.project_id WHERE r.id = ?",
    owner.roleId,
  );
  if (row === undefined) return { items, totalBytes, sharedFiles: [] };
  const pmTree = safeMemoryTree(memoryStore, { kind: "pm", pmId: row.pm_id });
  if (pmTree === null) return { items, totalBytes };
  return { items, totalBytes, sharedFiles: pmSharedFilesFromTree(pmTree).files };
}
