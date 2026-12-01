import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { delimiter, dirname } from "node:path";
import { resolveSpawn } from "../platform/win32/spawn-resolution.ts";
import { findServiceNpx, npmCacheDir, servicePath } from "./npm-config.ts";
import { cachedNpxLaunch, resolveCachedNpxCommand } from "./npx-cache.ts";
import type { WriteLaunchNpxShimInput } from "./sandbox-runtime.ts";

function envKey(env: NodeJS.ProcessEnv, key: string): string | undefined {
  return process.platform === "win32" ? Object.keys(env).find(k => k.toLowerCase() === key.toLowerCase()) : key in env ? key : undefined;
}

// Undo only the values Bellwood injected, so npm sees the environment the service would have without Bellwood.
function serviceEnv(env: NodeJS.ProcessEnv, config: WriteLaunchNpxShimInput): NodeJS.ProcessEnv {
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

function run(configFile: string, args: string[]): number {
  const config = JSON.parse(readFileSync(configFile, "utf8")) as WriteLaunchNpxShimInput;
  const self = dirname(configFile);
  const cache = config.cache ?? npmCacheDir(serviceEnv(process.env, config), process.cwd(), self);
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
  const launch = result && result.kind === "resolved" ? cachedNpxLaunch(result, env) : undefined;
  if (launch) {
    program = launch.command;
    args = launch.args;
    env = launch.env;
  } else {
    const dirs = servicePath(env, self);
    env.PATH = dirs.join(delimiter);
    program = findServiceNpx(dirs);
  }
  if (!program) { process.stderr.write("npx: executable not found on PATH\n"); return 127; }
  if (!win) process.execve!(program, [program, ...args], env as Record<string, string>);
  const command = resolveSpawn({ program, args, env, stdio: "inherit" });
  const child = spawnSync(command.file, command.args, { ...command.options, stdio: "inherit" });
  if (child.error) throw child.error;
  return child.status ?? 1;
}

process.exitCode = run(process.argv[2]!, process.argv.slice(3));
