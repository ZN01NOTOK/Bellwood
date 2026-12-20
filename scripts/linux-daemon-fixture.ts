import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { bwrapProbeArgs, osSandboxAvailable } from "../src/daemon/driver/write-scope.ts";
import type { E2eEnv } from "../test/e2e/harness.ts";

export function probeSandbox(dir: string, required: boolean) {
  mkdirSync(dir);
  writeFileSync(join(dir, "bwrap"), `#!/bin/sh
    export PATH="\${PATH#*:}"
    exec python3 -I test/linux/reap.py probe "$0.json" "$@"
  `, { mode: 0o700 });
  // Prime the daemon's real success cache with only this synchronous call under the probe subreaper.
  const path = process.env.PATH!;
  let available: boolean;
  try {
    process.env.PATH = dir + ":" + path;
    available = osSandboxAvailable();
  } finally {
    process.env.PATH = path;
  }
  const probe = JSON.parse(readFileSync(join(dir, "bwrap.json"), "utf8"));
  assert.deepEqual(probe.args, bwrapProbeArgs());
  assert(probe.exit >= 0 && (probe.exit === 0) === available && (!required || available), "Sandbox probe failed: " + JSON.stringify(probe));
  for (const [pid, status, name, sid] of probe.children) {
    assert(pid > 0 && status === 0 && name === "bwrap" && sid === probe.session, "Invalid probe child: " + JSON.stringify(probe));
  }
}

export async function startLinuxDaemon(env: E2eEnv, options: { requireSandbox: boolean; build?: string; resources?: boolean }) {
  const main = join(env.dir, "entry.mjs");
  const path = (name: string) => JSON.stringify(new URL(name, import.meta.url).href);
  writeFileSync(main, `import { spawn } from "node:child_process";
    import { homedir } from "node:os";
    if (${!!options.resources}) await import(${path("./linux-resource-fixture.ts")});
    const { probeSandbox } = await import(${JSON.stringify(import.meta.url)});
    probeSandbox(${JSON.stringify(env.dir + "/probe-")} + process.pid, ${options.requireSandbox});
    if (${!!options.build}) {
      const { runDaemonProcess } = await import(${path("../src/daemon/entry.ts")});
      const { observeLinux } = await import(${path("../src/daemon/platform/linux/observer.ts")});
      await runDaemonProcess({ userHome: homedir(), observeWorker: request => observeLinux(spawn, ${JSON.stringify(options.build)}, request) });
    } else await import(${path("../src/daemon/main.ts")});`);
  const daemon = await env.start({ main });
  const pid = daemon.child.pid;
  const probe = JSON.parse(readFileSync(join(env.dir, "probe-" + pid, "bwrap.json"), "utf8"));
  console.log(JSON.stringify({ pid, observed: !!options.build, probe }));
  return daemon;
}
