// Outer OS sandbox parameters for read-only Antigravity Workers.
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildReadonlyPolicy, type ReadonlyPolicy } from "../../shared/index.ts";
import { agyHomePaths } from "./paths.ts";
import { AGY_RUNTIME_DIRS, agyReadonlySandboxInput } from "./readonly.ts";

let home: string;
afterEach(() => rmSync(home, { recursive: true, force: true }));
const policy = (connectors: Partial<ReadonlyPolicy["connectors"]> = {}): ReadonlyPolicy =>
  buildReadonlyPolicy({ homeDir: home, stateDir: join(home, ".agent-hub/state"), connectors });

describe("agyReadonlySandboxInput", () => {
  it("keeps writable scope to tmpDir, agy runtime dirs/files, and caches while leaving Keychains readable", () => {
    home = realpathSync(mkdtempSync(join(tmpdir(), "agy-home-")));
    const real = (p: string) => p === "/tmp/ro-1" ? "/private/tmp/ro-1" : p;
    const input = agyReadonlySandboxInput({ homeDir: home, tmpDir: "/tmp/ro-1", policy: policy(), realpath: real });
    expect(input.tmpDir).toBe("/private/tmp/ro-1");
    expect(input.writableDirs).toEqual(expect.arrayContaining([
      ...AGY_RUNTIME_DIRS.map((d) => join(home, ".gemini", "antigravity-cli", d)),
    ]));
    expect(input.writableDirs).not.toContain(`${home}/.gemini/antigravity-cli/bin`);
    expect(input.writableDirs).toContain(join(home, ".gemini", "antigravity-cli", "mcp"));
    expect(input.writableFileGlobs).toContain(`${agyHomePaths(home).cliDir}/bin/agentapi*`);
    expect(input.writableFileRegexes.some(re => re.endsWith("/bin/agentapi[^/]*$"))).toBe(true);
    expect(input.writableFileRegexes.some((r) => r.includes("webm_encoder"))).toBe(false);
    expect(input.writableDirs).toContain(join(home, ".cache"));
    if (process.platform === "darwin") expect(input.writableDirs).toContain(`${home}/Library/Caches`);
    expect(input.writableDirs.some((d) => d.endsWith("/config") || d.endsWith("settings.json"))).toBe(false);
    expect(input.writableFileRegexes.some(re => re.endsWith("/conversation_summaries\\.db[^/]*$"))).toBe(true);
    expect(input.secretPaths).toContain(join(home, ".ssh"));
    expect(input.secretPaths).not.toContain(`${home}/Library/Keychains`);
    expect(input.secretPaths).toContain(join(home, ".aws"));
    expect(input.secretGlobs).toContain("**/.env");
  });
});
