import { spawnSync } from "node:child_process";
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { basename, delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { winPathEntries } from "../../shared/path-entries.ts";
import { NPM_CONFIG_QUERY_MAX_BYTES, NPM_CONFIG_QUERY_TIMEOUT_MS } from "../../shared/limits.ts";
import { normalizePathForComparison } from "../platform/win32/path-key.ts";
import { resolveSpawn } from "../platform/win32/spawn-resolution.ts";
import { firstEnvKey } from "../platform/win32/windows-cmd-shim-resolution.ts";

const win = process.platform === "win32";

function pathKey(dir: string) {
  try { return normalizePathForComparison(realpathSync.native(dir)); }
  catch { return normalizePathForComparison(resolve(dir)); }
}

function executable(file: string): boolean {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch { return false; }
}

/** PATH entries the service sees once the launcher drops its own directory. */
export function servicePath(env: NodeJS.ProcessEnv, launcherDir?: string, platform: NodeJS.Platform = process.platform): string[] {
  const isWin = platform === "win32";
  const key = isWin ? firstEnvKey(env, "PATH") : "PATH";
  const raw = (key && env[key]) || "";
  const dirs = isWin ? winPathEntries(raw) : raw.split(delimiter);
  const self = launcherDir === undefined ? undefined : pathKey(launcherDir);
  return dirs.filter(dir => self === undefined || pathKey(dir || ".") !== self);
}

export function findServiceNpx(dirs: readonly string[], platform: NodeJS.Platform = process.platform): string | undefined {
  for (const dir of dirs) {
    for (const name of platform === "win32" ? ["npx.exe", "npx.cmd"] : ["npx"]) {
      const file = resolve(dir, name);
      if (executable(file)) return file;
    }
  }
  return undefined;
}

// The npm from the same installation as this npx reads the same global and builtin npmrc and runs under the same node.
function companionNpm(npx: string): string | undefined {
  if (!win) {
    try {
      const real = realpathSync(npx);
      const cli = join(dirname(real), "npm-cli.js");
      if (basename(real) === "npx-cli.js" && executable(cli)) return cli;
    } catch {}
  }
  const npm = join(dirname(npx), "npm" + (win ? npx.slice(-4) : ""));
  return executable(npm) ? npm : undefined;
}

/** Asks the npm behind the service's own npx which cache it uses; undefined when that npm cannot answer. */
export function npmCacheDir(env: NodeJS.ProcessEnv, cwd: string, launcherDir?: string): string | undefined {
  const dirs = servicePath(env, launcherDir);
  const npx = findServiceNpx(dirs);
  const npm = npx && companionNpm(npx);
  if (!npm) return undefined;
  const queryEnv = { ...env, [(win && firstEnvKey(env, "PATH")) || "PATH"]: dirs.join(delimiter) };
  // These flags only stop npm from writing logs or update checks; neither changes which cache it reports.
  const cmd = resolveSpawn({ program: npm, args: ["config", "get", "cache", "--no-update-notifier", "--logs-max=0"], env: queryEnv });
  const out = spawnSync(cmd.file, cmd.args, { ...cmd.options, cwd, stdio: ["ignore", "pipe", "ignore"], encoding: "utf8",
    timeout: NPM_CONFIG_QUERY_TIMEOUT_MS, maxBuffer: NPM_CONFIG_QUERY_MAX_BYTES });
  const cache = out.status === 0 ? out.stdout.trim() : "";
  return cache && !/[\r\n]/.test(cache) && isAbsolute(cache) ? resolve(cache) : undefined;
}
