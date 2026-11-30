import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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

export const runHelper = `const { execFileSync } = require("node:child_process");
const helper = process.platform === "win32"
  ? execFileSync(process.env.ComSpec, ["/d", "/c", "bellwood-helper"])
  : execFileSync("bellwood-helper");
const label = helper.toString().trim();`;
