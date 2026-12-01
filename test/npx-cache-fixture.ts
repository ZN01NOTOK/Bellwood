import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, cpSync, linkSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { resolveNpmCliJsPath } from "../src/daemon/provider-manager/recipes.ts";

export const fixtureSpec = "bellwood-fixture@1.0.0";

export function installNpxFixture(root: string, label: string, script: string): string {
  const cache = join(root, label, "cache");
  const pkg = join(root, label, "package");
  const hash = createHash("sha512").update(fixtureSpec).digest("hex").slice(0, 16);
  const prefix = join(cache, "_npx", hash);
  mkdirSync(pkg, { recursive: true });
  mkdirSync(prefix, { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({
    name: "bellwood-fixture", version: "1.0.0", bin: { "bellwood-fixture": "index.cjs", "bellwood-helper": "helper.cjs" },
  }));
  writeFileSync(join(pkg, "index.cjs"), "#!/usr/bin/env node\n" + script, { mode: 0o755 });
  writeFileSync(join(pkg, "helper.cjs"), "#!/usr/bin/env node\nconsole.log(" + JSON.stringify(label) + ");", { mode: 0o755 });
  writeFileSync(join(prefix, "package.json"), JSON.stringify({ _npx: { packages: [fixtureSpec] } }));
  const npm = resolveNpmCliJsPath();
  if (!npm) throw new Error("npm CLI missing from Node installation");
  execFileSync(process.execPath, [npm, "install", "--offline", "--install-links", "--ignore-scripts", "--no-fund", "--no-audit", pkg], {
    cwd: prefix, env: { ...process.env, npm_config_cache: cache }, stdio: "pipe",
  });
  return cache;
}

export async function cacheFixtureMetadata(npm: string, cwd: string, ...envs: NodeJS.ProcessEnv[]): Promise<string> {
  const [name, version] = fixtureSpec.split("@") as [string, string];
  const server = createServer((req, res) => {
    if (req.url !== "/" + name) { res.writeHead(404).end(); return; }
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "max-age=3600" });
    res.end(JSON.stringify({ name, "dist-tags": { latest: version }, versions: {
      [version]: { name, version, bin: { [name]: "index.cjs" }, dist: { tarball: registry + "fixture.tgz" } },
    } }));
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const registry = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  try {
    for (const env of envs) {
      await promisify(execFile)(process.execPath, [npm, "exec", "--registry", registry, "--offline=false", "--yes", "--", fixtureSpec], { cwd, env });
    }
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
  return registry;
}

export const runHelper = `const { execFileSync } = require("node:child_process");
const helper = process.platform === "win32"
  ? execFileSync(process.env.ComSpec, ["/d", "/c", "bellwood-helper"])
  : execFileSync("bellwood-helper");
const label = helper.toString().trim();`;

export interface SeparateNpm { readonly bin: string; readonly prefix: string; readonly npmDir: string; readonly node: string; readonly npx: string }

// A second node and npm under their own prefix, so npm derives a different global and builtin npmrc than the test runner's.
export function installSeparateNpm(root: string): SeparateNpm {
  const npm = resolveNpmCliJsPath();
  if (!npm) throw new Error("npm CLI missing from Node installation");
  const win = process.platform === "win32";
  const prefix = join(root, "user-node");
  const bin = win ? prefix : join(prefix, "bin");
  const npmDir = win ? join(prefix, "node_modules", "npm") : join(prefix, "lib", "node_modules", "npm");
  mkdirSync(bin, { recursive: true });
  const node = join(bin, win ? "node.exe" : "node");
  try { linkSync(process.execPath, node); } catch { copyFileSync(process.execPath, node); }
  cpSync(dirname(dirname(npm)), npmDir, { recursive: true });
  if (win) {
    for (const name of ["npm", "npx"]) {
      writeFileSync(join(bin, name + ".cmd"), `@"%~dp0node.exe" "%~dp0node_modules\\npm\\bin\\${name}-cli.js" %*\r\n`);
    }
  } else {
    for (const name of ["npm", "npx"]) symlinkSync(`../lib/node_modules/npm/bin/${name}-cli.js`, join(bin, name));
  }
  return { bin, prefix, npmDir, node, npx: join(bin, win ? "npx.cmd" : "npx") };
}
