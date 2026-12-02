import { readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { DATA_DIR_DENY_LIST_MAX } from "../../shared/limits.ts";
import { resolveHubPaths } from "../../shared/paths.ts";
import { DriverError, type DataDirReadScope } from "../../shared/index.ts";
import { isPathInsideOrEqual, normalizePathForComparison } from "../platform/index.ts";

const LEGACY_DATA_DIR_ENTRIES: readonly string[] = [join("run", "tunnel")];
const KNOWN_LAUNCH_DIR_ENTRIES: readonly string[] = [
  "prompt.md",
  "settings.json",
  "bin",
  "skills",
  "review-hooks",
  "upstream",
  "agy-rules",
  "dsh-sandbox.patch.json",
  "dsh-system-prompt.patch.json",
  "dsh-skills.patch.json",
  "dsh-model.patch.json",
  "dsh-readonly.patch.json",
  "dsh-readonly-state",
];

function knownDataDirPaths(dataDir: string): string[] {
  const { home: _home, vendorPaths: _vendorPaths, ...layout } = resolveHubPaths({}, dataDir, { home: dataDir });
  const db = layout.dbFile;
  const inside = (p: string) => normalizePathForComparison(p) !== normalizePathForComparison(dataDir) && isPathInsideOrEqual(dataDir, p);
  return [...Object.values(layout), `${db}-wal`, `${db}-shm`, `${db}-journal`, ...LEGACY_DATA_DIR_ENTRIES.map((rel) => join(dataDir, rel))].filter(inside);
}

// When a tool-layer scope opens a subdirectory inside state/launch/<session>/, deny sibling launch files even before they are written.
function knownLaunchSiblingPaths(scope: DataDirReadScope): string[] {
  const launchRoot = join(scope.dataDir, "state", "launch");
  const sessionDirs = new Set<string>();
  const out: string[] = [];
  for (const p of [...scope.readable, ...scope.connectable]) {
    if (!isPathInsideOrEqual(launchRoot, p) || normalizePathForComparison(p) === normalizePathForComparison(launchRoot)) continue;
    const parts = relative(launchRoot, p).split(/[\\/]+/).filter(Boolean);
    if (parts.length < 2) continue;
    const sessionDir = join(launchRoot, parts[0]!);
    const key = normalizePathForComparison(sessionDir);
    if (sessionDirs.has(key)) continue;
    sessionDirs.add(key);
    for (const entry of KNOWN_LAUNCH_DIR_ENTRIES) out.push(join(sessionDir, entry));
  }
  return out;
}

/** Some layers cannot express "allow inside a denied dir" (claude Read rules, agy rules, MXC deniedPaths), so the read boundary is expanded into a flat deny list. */
export function dataDirDenyList(scope: DataDirReadScope, listDir: (dir: string) => string[] = (dir) => readdirSync(dir)): string[] {
  const allowed = [...scope.readable, ...scope.connectable];
  const covered = (p: string) => allowed.some((a) => isPathInsideOrEqual(a, p));
  const leadsTo = (p: string) => allowed.some((a) => a !== p && isPathInsideOrEqual(p, a));
  const denied: string[] = [];
  const seen = new Set<string>();
  const deny = (p: string) => {
    const key = normalizePathForComparison(p);
    if (seen.has(key)) return;
    seen.add(key);
    denied.push(p);
    if (denied.length > DATA_DIR_DENY_LIST_MAX) {
      throw new DriverError("spawn_failed", `数据目录读边界展开后超过 ${DATA_DIR_DENY_LIST_MAX} 项（${scope.dataDir}），拒绝启动`);
    }
  };
  const walk = (dir: string) => {
    let names: string[];
    try {
      names = listDir(dir);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return;
      if (code === "ENOTDIR") return deny(dir);
      throw new DriverError("spawn_failed", `数据目录读边界展开失败：列不出 ${dir}（${code ?? String(error)}），拒绝启动`);
    }
    for (const name of [...names].sort()) {
      const child = join(dir, name);
      if (covered(child)) continue;
      if (leadsTo(child)) walk(child);
      else deny(child);
    }
  };
  walk(scope.dataDir);
  for (const known of [...knownDataDirPaths(scope.dataDir), ...knownLaunchSiblingPaths(scope)]) {
    let current = scope.dataDir;
    for (const part of relative(scope.dataDir, known).split(sep)) {
      current = join(current, part);
      if (covered(current)) break;
      if (!leadsTo(current)) {
        deny(current);
        break;
      }
    }
  }
  return denied.sort();
}

/** Tool-level layers drop this session's own launch dir while preserving any explicitly kept subdirectories inside it. */
export function toolLayerReadScope(scope: DataDirReadScope, launchDir: string, keepReadable: readonly string[] = []): DataDirReadScope {
  const own = normalizePathForComparison(launchDir);
  const dataDirKey = normalizePathForComparison(scope.dataDir);
  const readable = scope.readable.filter((p) => normalizePathForComparison(p) !== own);
  const covered = (p: string) => readable.some((r) => isPathInsideOrEqual(r, p));
  for (const raw of keepReadable) {
    if (normalizePathForComparison(raw) === dataDirKey || !isPathInsideOrEqual(scope.dataDir, raw) || covered(raw)) continue;
    readable.push(raw);
  }
  return { ...scope, readable };
}
