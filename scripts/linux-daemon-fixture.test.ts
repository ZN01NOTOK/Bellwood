import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

describe.runIf(process.platform === "linux")("Linux dispatch probe isolation", () => {
  function run(kind: "missing" | "success" | "wrong-session" | "wrong-name" | "failed" | "leaked") {
    const dir = mkdtempSync(join(tmpdir(), "probe-"));
    const bin = join(dir, "bin");
    mkdirSync(bin);
    try {
      symlinkSync("/usr/bin/python3", join(bin, "python3"));
      symlinkSync(kind === "failed" ? "/bin/false" : "/bin/true", join(dir, "bwrap"));
      if (kind !== "missing") writeFileSync(join(bin, "bwrap"), `#!/usr/bin/python3 -I
import os
if not os.fork():
    ${kind === "wrong-session" ? "os.setsid()" : "pass"}
    os.execl(${JSON.stringify(kind === "wrong-name" ? "/bin/true" : join(dir, "bwrap"))}, "bwrap")
`, { mode: 0o700 });
      const program = `import { execFileSync } from "node:child_process";
        import { probeSandbox } from "./scripts/linux-daemon-fixture.ts";
        import { osSandboxAvailable } from "./src/daemon/driver/write-scope.ts";
        const path = process.env.PATH;
        probeSandbox(${JSON.stringify(join(dir, "probe"))}, ${kind !== "missing"});
        if (process.env.PATH !== path) throw Error("PATH changed");
        if (osSandboxAvailable() !== ${kind !== "missing"}) throw Error("availability changed");
        if (${kind === "leaked"}) execFileSync("bwrap", { stdio: "ignore" });`;
      return spawnSync("/usr/bin/python3", ["-I", "test/linux/reap.py", "dispatch", process.execPath, "--input-type=module", "-e", program],
        { env: { PATH: bin }, encoding: "utf8" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it.each(["missing", "success"] as const)("keeps the outer reaper empty on %s", kind => {
    const result = run(kind);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("dispatch ECHILD []");
  });

  it.each(["wrong-session", "wrong-name", "failed"] as const)("rejects a %s probe child", kind => {
    const result = run(kind);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Invalid probe child");
  });

  it("still fails for an ordinary orphan named bwrap exiting zero", () => {
    const result = run("leaked");
    expect(result.stdout).toMatch(/dispatch adopted \d+ bwrap session \d+\s+dispatch ECHILD \[\(\d+, 0\)\]/);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("unexpected child from dispatch");
  });
});
