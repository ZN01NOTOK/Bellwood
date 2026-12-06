import { closeSync, existsSync, mkdtempSync, openSync, readdirSync, rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { killChildAndWait } from "../src/daemon/driver/process.ts";
import { spawnOwnedProcess } from "../src/daemon/platform/index.ts";
import { writeExecutableNodeScript } from "./fake-cli-shim.ts";
import {
  buildAtomicWriteSnippet,
  buildWritePidFileSnippet,
  readPidFile,
  tryReadPidFile,
  waitForJsonFile,
  waitForPidFile,
  writeFileAtomicSync,
  writePidFileSync,
} from "./pid-file.ts";

describe("atomic PID file test helpers (TOCTOU regression)", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "bw-pid-file-test-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("waits past a 0-byte open-before-write window instead of throwing on empty content", async () => {
    const pidFile = join(dir, "abort-agy-models.pid");
    const fd = openSync(pidFile, "w");
    expect(existsSync(pidFile)).toBe(true);
    expect(() => readPidFile(pidFile)).toThrow(/Expected valid PID.*got ""/);
    expect(tryReadPidFile(pidFile)).toBeNull();

    const writer = setTimeout(() => {
      try {
        writeSync(fd, "43210\n");
      } finally {
        closeSync(fd);
      }
    }, 35);

    try {
      const pid = await waitForPidFile(pidFile, { timeout: 2_000, interval: 5 });
      expect(pid).toBe(43210);
    } finally {
      clearTimeout(writer);
    }
  });

  it("waits past a 0-byte or half-written JSON file in waitForJsonFile", async () => {
    const readyFile = join(dir, "ready.json");
    const fd = openSync(readyFile, "w");
    writeSync(fd, '{"vitestPid":123,');

    const writer = setTimeout(() => {
      try {
        writeSync(fd, '"workerPid":456}');
      } finally {
        closeSync(fd);
      }
    }, 35);

    try {
      const info = await waitForJsonFile<{ vitestPid: number; workerPid: number }>(readyFile, {
        timeout: 2_000,
        interval: 5,
      });
      expect(info).toEqual({ vitestPid: 123, workerPid: 456 });
    } finally {
      clearTimeout(writer);
    }
  });

  it("publishes via a same-directory temp file + renameSync and retries transient Windows EPERM/EBUSY locks", () => {
    const pidFile = join(dir, "atomic.pid");
    const seenRenames: Array<{ src: string; dst: string; srcContentExists: boolean }> = [];
    let attempts = 0;

    writePidFileSync(pidFile, 54321, {
      platform: "win32",
      delaysMs: [1, 1, 1],
      renameImpl: (src, dst) => {
        attempts += 1;
        seenRenames.push({ src, dst, srcContentExists: existsSync(src) });
        if (attempts === 1) {
          throw Object.assign(new Error("EPERM"), { code: "EPERM" });
        }
        if (attempts === 2) {
          throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
        }
        process.getBuiltinModule("node:fs").renameSync(src, dst);
      },
    });

    expect(attempts).toBe(3);
    expect(seenRenames[0]?.srcContentExists).toBe(true);
    expect(seenRenames[0]?.dst).toBe(pidFile);
    expect(readPidFile(pidFile)).toBe(54321);
    expect(readdirSync(dir)).toEqual(["atomic.pid"]);
  });

  it("cleans up the temp file when renameSync fails with a non-retryable error", () => {
    const target = join(dir, "fail.pid");
    expect(() =>
      writeFileAtomicSync(target, "12345\n", {
        platform: "darwin",
        renameImpl: () => {
          throw Object.assign(new Error("EXDEV"), { code: "EXDEV" });
        },
      }),
    ).toThrow(/EXDEV/);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("rejects non-PID or dangerous values (0, 1, negative, trailing garbage) and reports observed state on timeout", async () => {
    for (const bad of ["", "   ", "0", "1", "-42", "123abc", "NaN"]) {
      const f = join(dir, "bad.pid");
      writeFileAtomicSync(f, bad);
      expect(tryReadPidFile(f)).toBeNull();
      expect(() => readPidFile(f)).toThrow(/Expected valid PID/);
    }

    const stuckEmpty = join(dir, "stuck-empty.pid");
    writeFileAtomicSync(stuckEmpty, "");
    await expect(waitForPidFile(stuckEmpty, { timeout: 25, interval: 5 })).rejects.toThrow(/observed ""/);
  });

  it("spawns real CJS and ESM child scripts using inline atomic write snippets without temp leftovers", async () => {
    const pidFile = join(dir, "child.pid");
    const jsonFile = join(dir, "child.json");
    writePidFileSync(pidFile, 22222);

    const bin = writeExecutableNodeScript(
      join(dir, "fake-probe"),
      `import { setInterval } from "node:timers";
${buildWritePidFileSnippet(pidFile)}
${buildAtomicWriteSnippet(JSON.stringify(jsonFile), "JSON.stringify({ pid: process.pid })")}
setInterval(() => {}, 1000);
`,
    );
    const { child } = spawnOwnedProcess(bin, [], { cwd: dir, stdio: ["ignore", "ignore", "ignore"] });
    try {
      const childPid = await waitForPidFile(pidFile, { timeout: 10_000, excludePid: 22222 });
      const info = await waitForJsonFile<{ pid: number }>(jsonFile, { timeout: 10_000 });
      expect(childPid).toBeGreaterThan(1);
      expect(childPid).not.toBe(22222);
      expect(info.pid).toBe(childPid);
      expect(readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    } finally {
      await killChildAndWait(child);
    }
  });
});
