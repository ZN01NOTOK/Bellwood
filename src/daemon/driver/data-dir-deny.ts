import { readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { DATA_DIR_DENY_LIST_MAX } from "../../shared/limits.ts";
import { resolveHubPaths } from "../../shared/paths.ts";
import { DriverError, type DataDirReadScope, type IsolatedReadDir } from "../../shared/index.ts";
import { isPathInsideOrEqual, normalizePathForComparison } from "../platform/index.ts";

const LEGACY_DATA_DIR_ENTRIES: readonly string[] = [join("run", "tunnel")];

function knownDataDirPaths(dataDir: string): string[] {
  const { home: _home, vendorPaths: _vendorPaths, ...layout } = resolveHubPaths({}, dataDir, { home: dataDir });
  const db = layout.dbFile;
  const inside = (p: string) => normalizePathForComparison(p) !== normalizePathForComparison(dataDir) && isPathInsideOrEqual(dataDir, p);
  return [...Object.values(layout), `${db}-wal`, `${db}-shm`, `${db}-journal`, ...LEGACY_DATA_DIR_ENTRIES.map((rel) => join(dataDir, rel))].filter(inside);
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
  for (const known of knownDataDirPaths(scope.dataDir)) {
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

/** Tool-level layers drop this session's own launch dir so state/ stays a single static denied entry. */
export function toolLayerReadScope(scope: DataDirReadScope, launchDir: string): DataDirReadScope {
  const own = normalizePathForComparison(launchDir);
  return { ...scope, readable: scope.readable.filter((p) => normalizePathForComparison(p) !== own) };
}

/** Flat deny entries for an isolated read root in layers (such as MXC) that cannot allow a child inside a denied dir. */
export function isolatedReadDirDenyList(
  iso: IsolatedReadDir,
  real: (p: string) => string = (p) => p,
  listDir: (dir: string) => string[] = (dir) => readdirSync(dir),
): string[] {
  const root = real(iso.root);
  if (iso.allow === undefined) return [root];
  const allowKey = normalizePathForComparison(real(iso.allow));
  let names: string[];
  try {
    names = listDir(root);
  } catch {
    // When root is already locked against listing (POSIX 0o100 or Win32 DENY RD), siblings cannot be listed by the sandbox either.
    return [];
  }
  const denied: string[] = [];
  for (const name of [...names].sort()) {
    const child = join(root, name);
    if (normalizePathForComparison(real(child)) !== allowKey) denied.push(child);
  }
  return denied;
}
