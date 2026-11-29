import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { canonicalizeVitestInvocation, runVitest } from "./test-related.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("scripts/test-related.ts symlinked cwd and Vitest filter canonicalization (S2)", () => {
  it.skipIf(process.platform === "win32")("canonicalizes symlinked cwd and contained absolute CLI args while leaving flags and relative paths intact", () => {
    const base = mkdtempSync(join(tmpdir(), "related-canon-unit-"));
    tempDirs.push(base);
    const realDir = join(base, "real-dir");
    const linkDir = join(base, "link-dir");
    mkdirSync(realDir, { recursive: true });
    symlinkSync(realDir, linkDir);

    const configFile = join(linkDir, "vitest.probe.config.mjs");
    const testFile = join(linkDir, "forks-probe.test.mjs");
    writeFileSync(configFile, "export default {};\n");
    writeFileSync(testFile, "");

    const canonicalDir = realpathSync.native(realDir);
    const result = canonicalizeVitestInvocation(
      ["run", "--pool=forks", "--config", configFile, "relative.test.ts", testFile],
      linkDir,
    );

    expect(result.cwd).toBe(canonicalDir);
    expect(result.args).toEqual([
      "run",
      "--pool=forks",
      "--config",
      join(canonicalDir, "vitest.probe.config.mjs"),
      "relative.test.ts",
      join(canonicalDir, "forks-probe.test.mjs"),
    ]);
  });

  it("preserves non-existent or relative paths without throwing across platforms", () => {
    const base = mkdtempSync(join(tmpdir(), "related-canon-plain-"));
    tempDirs.push(base);
    const result = canonicalizeVitestInvocation(["run", "--passWithNoTests", "src/example.test.ts"], base);
    expect(result.args).toEqual(["run", "--passWithNoTests", "src/example.test.ts"]);
    expect(result.cwd).toBe(realpathSync.native(base));
  });

  it.skipIf(process.platform === "win32")(
    "runs a real Vitest forks test when cwd and absolute CLI paths traverse a symlink",
    { timeout: 30_000 },
    async () => {
      const base = mkdtempSync(join(tmpdir(), "related-symlink-run-"));
      tempDirs.push(base);
      const realDir = join(base, "real-work");
      const linkDir = join(base, "link-work");
      mkdirSync(realDir, { recursive: true });
      symlinkSync(realDir, linkDir);

      const readyFile = join(linkDir, "worker-ready.txt");
      const vitestConfig = join(linkDir, "vitest.probe.config.mjs");
      const probeTest = join(linkDir, "symlink-probe.test.mjs");

      writeFileSync(
        vitestConfig,
        'export default { test: { pool: "forks", include: ["symlink-probe.test.mjs"], testTimeout: 15000 } };\n',
      );
      writeFileSync(
        probeTest,
        `import { writeFileSync } from "node:fs";
import { expect, it } from "vitest";
it("runs via symlinked cwd", () => {
  writeFileSync(${JSON.stringify(readyFile)}, String(process.pid));
  expect(true).toBe(true);
});
`,
      );

      const exitCode = await runVitest(
        ["run", "--pool=forks", "--config", vitestConfig, probeTest],
        { cwd: linkDir, tmpRoot: linkDir },
      );

      expect(exitCode).toBe(0);
      expect(existsSync(readyFile)).toBe(true);
      expect(Number.parseInt(readFileSync(readyFile, "utf8").trim(), 10)).toBeGreaterThan(1);
    },
  );
});
