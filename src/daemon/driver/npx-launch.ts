import { spawnSync } from "node:child_process";
import { accessSync, constants, readFileSync, realpathSync, statSync } from "node:fs";
import { delimiter, dirname, resolve } from "node:path";
import { resolveSpawn } from "../platform/win32/spawn-resolution.ts";
import { normalizePathForComparison } from "../platform/win32/path-key.ts";
import { resolveCachedNpxCommand } from "./npx-cache.ts";
import type { WriteLaunchNpxShimInput } from "./sandbox-runtime.ts";

function pathKey(dir: string) {
  try { return normalizePathForComparison(realpathSync.native(dir)); }
  catch { return normalizePathForComparison(resolve(dir)); }
}

function run(configFile: string, args: string[]): number {
  const config = JSON.parse(readFileSync(configFile, "utf8")) as WriteLaunchNpxShimInput;
  const result = resolveCachedNpxCommand({
    ...config, command: "npx", args, cwd: process.cwd(),
    env: { ...process.env, npm_config_cache: config.lookupCache ?? process.env.npm_config_cache },
  });
  const win = process.platform === "win32";
  let program: string | undefined;
  if (result.kind === "resolved") {
    program = result.executable;
    args = [...result.args];
    if (win && !program.toLowerCase().endsWith(".exe")) {
      args.unshift(program);
      program = process.execPath;
    }
  } else {
    const self = pathKey(dirname(configFile));
    const dirs = (process.env.PATH ?? "").split(delimiter).filter(dir => pathKey(dir || ".") !== self);
    process.env.PATH = dirs.join(delimiter);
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
  if (!win) process.execve!(program, [program, ...args], process.env as Record<string, string>);
  const command = resolveSpawn({ program, args, stdio: "inherit" });
  const child = spawnSync(command.file, command.args, { ...command.options, stdio: "inherit" });
  if (child.error) throw child.error;
  return child.status ?? 1;
}

process.exitCode = run(process.argv[2]!, process.argv.slice(3));
