import { spawnSync } from "node:child_process";
import { accessSync, constants, readFileSync, realpathSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { delimiter, dirname, resolve } from "node:path";
import { resolveSpawn } from "../platform/win32/spawn-resolution.ts";
import { normalizePathForComparison } from "../platform/win32/path-key.ts";
import { cachedNpxLaunch, npmCacheOverrides, resolveCachedNpxCommand, serviceNpmCache } from "./npx-cache.ts";
import type { WriteLaunchNpxShimInput } from "./sandbox-runtime.ts";

function pathKey(dir: string) {
  try { return normalizePathForComparison(realpathSync.native(dir)); }
  catch { return normalizePathForComparison(resolve(dir)); }
}

type LauncherConfig = WriteLaunchNpxShimInput & { npmCli: string | null };

async function lookupNpmCache(config: LauncherConfig, env: NodeJS.ProcessEnv) {
  if (!config.npmCli) return undefined;
  const selected = serviceNpmCache(env, config.lookupCache, config.isolatedCache);
  const lookupEnv = Object.fromEntries(Object.entries(env).filter(([key]) => key.toLowerCase() !== "npm_config_cache"));
  if (selected) lookupEnv.npm_config_cache = selected;
  try {
    // Load npm's own config inside the sandbox without starting its cache or log writers.
    const requireFromNpm = createRequire(config.npmCli);
    const Config = requireFromNpm("@npmcli/config");
    const definitions = requireFromNpm("@npmcli/config/lib/definitions");
    const npm = new Config({ ...definitions, npmPath: dirname(dirname(config.npmCli)),
      argv: [process.execPath, config.npmCli, "exec"], env: lookupEnv });
    await npm.load();
    const cache: unknown = npm.get("cache");
    return typeof cache === "string" ? cache : undefined;
  } catch {
    return undefined;
  }
}

async function run(configFile: string, args: string[]): Promise<number> {
  const config = JSON.parse(readFileSync(configFile, "utf8")) as LauncherConfig;
  let env = process.env;
  const cache = await lookupNpmCache(config, env);
  const result = cache && resolveCachedNpxCommand({
    command: "npx", args, cwd: process.cwd(), homeDir: config.homeDir, lookupCache: cache,
    secretPaths: config.secretPaths, protectedRoots: config.protectedRoots,
  });
  const writeCache = config.isolatedCache ?? serviceNpmCache(env, config.lookupCache);
  if (writeCache) env = { ...env, ...npmCacheOverrides(env, writeCache) };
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
