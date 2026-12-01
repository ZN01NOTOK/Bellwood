import { spawnSync } from "node:child_process";
import { accessSync, constants, readFileSync, realpathSync, statSync } from "node:fs";
import { delimiter, dirname, resolve } from "node:path";
import { resolveSpawn } from "../platform/win32/spawn-resolution.ts";
import { normalizePathForComparison } from "../platform/win32/path-key.ts";
import { npmCacheDir } from "./npm-config.ts";
import { cachedNpxLaunch, resolveCachedNpxCommand } from "./npx-cache.ts";
import type { WriteLaunchNpxShimInput } from "./sandbox-runtime.ts";

function pathKey(dir: string) {
  try { return normalizePathForComparison(realpathSync.native(dir)); }
  catch { return normalizePathForComparison(resolve(dir)); }
}

type LauncherConfig = WriteLaunchNpxShimInput & { npmCli: string | null };

function envKey(env: NodeJS.ProcessEnv, key: string): string | undefined {
  return process.platform === "win32" ? Object.keys(env).find(k => k.toLowerCase() === key.toLowerCase()) : key in env ? key : undefined;
}

// Undo only the values Bellwood injected, so npm sees the environment the service would have without Bellwood.
function serviceEnv(env: NodeJS.ProcessEnv, config: LauncherConfig): NodeJS.ProcessEnv {
  const restored = { ...env };
  for (const [key, value] of Object.entries(config.injected ?? {})) {
    const actual = envKey(restored, key);
    if (actual === undefined || restored[actual] !== value) continue;
    const prior = config.inherited?.[key];
    if (prior == null) delete restored[actual];
    else restored[actual] = prior;
  }
  return restored;
}

async function run(configFile: string, args: string[]): Promise<number> {
  const config = JSON.parse(readFileSync(configFile, "utf8")) as LauncherConfig;
  const cache = config.cache ?? (config.npmCli ? await npmCacheDir(config.npmCli, serviceEnv(process.env, config)) : undefined);
  const result = cache && resolveCachedNpxCommand({
    command: "npx", args, cwd: process.cwd(), homeDir: config.homeDir, cache,
    secretPaths: config.secretPaths, protectedRoots: config.protectedRoots,
  });
  // The launcher only execs from here on, so it edits its own environment; Windows keys stay case-insensitive.
  let env = process.env;
  if (config.isolatedCache) {
    for (const key of Object.keys(env)) if (key.toLowerCase() === "npm_config_cache") delete env[key];
    env.npm_config_cache = config.isolatedCache;
  }
  const win = process.platform === "win32";
  let program: string | undefined;
  if (result && result.kind === "resolved") {
    const launch = cachedNpxLaunch(result, env);
    program = launch.command;
    args = launch.args;
    env = launch.env;
  } else {
    const self = pathKey(dirname(configFile));
    const dirs = (process.env.PATH ?? "").split(delimiter).filter(dir => pathKey(dir || ".") !== self);
    env.PATH = dirs.join(delimiter);
    for (const dir of dirs) {
      for (const name of win ? ["npx.exe", "npx.cmd"] : ["npx"]) {
        const file = resolve(dir, name);
        try {
          accessSync(file, constants.X_OK);
          if (statSync(file).isFile()) { program = file; break; }
        } catch {}
      }
      if (program) break;
    }
  }
  if (!program) { process.stderr.write("npx: executable not found on PATH\n"); return 127; }
  if (!win) process.execve!(program, [program, ...args], env as Record<string, string>);
  const command = resolveSpawn({ program, args, env, stdio: "inherit" });
  const child = spawnSync(command.file, command.args, { ...command.options, stdio: "inherit" });
  if (child.error) throw child.error;
  return child.status ?? 1;
}

process.exitCode = await run(process.argv[2]!, process.argv.slice(3));
