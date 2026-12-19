import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { assertDaemonSocketPathsFit, MAX_UNIX_SOCKET_PATH_BYTES, resolveHubPaths } from "../../src/shared/paths.ts";
import { leakedChildren, trackedChildren } from "../spawn-guard.ts";
import { scanTempPrefix } from "./scan.ts";
import { desktopSpec, scanPlan } from "./scan-spec.ts";
import { startIsolatedDaemon } from "./seed.ts";

describe("desktop scan startup", () => {
  it.skipIf(process.platform === "win32")("fits both sockets under a long temporary path", () => {
    const paths = (prefix: string) => resolveHubPaths({}, tmpdir(), { home: join(prefix + "XXXXXX", "work", "standard", "home") });
    vi.stubEnv("TMPDIR", join("/tmp", "界".repeat(18)));
    try {
      expect(() => assertDaemonSocketPathsFit(paths(join(tmpdir(), "bellwood-scan-")))).toThrow(/hub\.sock/);
      expect(() => assertDaemonSocketPathsFit(paths(scanTempPrefix()))).not.toThrow();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("reaps the scan daemon before reporting a startup timeout", async () => {
    const dir = mkdtempSync(scanTempPrefix());
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const startup = startIsolatedDaemon({ home: join(dir, "home"), repoRoot: process.cwd() });
      expect(leakedChildren()).toHaveLength(1);
      vi.advanceTimersByTime(15_000);
      await expect(startup).rejects.toThrow(/15 秒/);
      expect(leakedChildren()).toHaveLength(0);
    } finally {
      vi.useRealTimers();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")("rejects an oversized admin socket before spawning", async () => {
    const dir = mkdtempSync(scanTempPrefix());
    try {
      const hub = join(realpathSync.native(dir), "run", "hub.sock");
      const home = join(dir, "a".repeat(MAX_UNIX_SOCKET_PATH_BYTES - Buffer.byteLength(hub) - 1));
      const before = trackedChildren().length;
      await expect(startIsolatedDaemon({ home, repoRoot: process.cwd() })).rejects.toThrow(/admin\.sock/);
      expect(trackedChildren()).toHaveLength(before);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("desktop design decisions", () => {
  it("pins the approved reading roles and geometry independently of token changes", () => {
    expect(desktopSpec("md", "light", false)).toMatchObject({
      root: 16, body: 15, draft: 15, code: 14, secondary: 13.5, metadata: 12, weight: 400,
      markdownLeading: 1.65, bubbleLeading: 1.625, action: 32, shell: 28, field: 12, dialog: 20, pill: 9999,
      focus: "rgb(120, 120, 120)", on: "rgb(56, 131, 250)", off: "rgb(138, 138, 138)",
    });
    expect(desktopSpec("xl", "dark", false)).toMatchObject({
      root: 19, body: 17.8125, draft: 17.8125, code: 16.625, action: 38,
      focus: "rgb(146, 146, 146)", on: "rgb(56, 131, 250)", off: "rgb(112, 112, 112)",
    });
    expect(desktopSpec("md", "light", true)).toMatchObject({ draft: 16, body: 15, target: 44 });
  });

  it("requires both themes, desktop sizes, scales and actual scenes", () => {
    for (const id of ["pm", "worker", "side-chat", "router", "new-pm", "profile", "memory", "settings", "stop", "markdown"]) {
      const jobs = scanPlan([id], true);
      const matrix = jobs.filter(j => !j.touch).map(j => [j.theme, j.scale, j.viewport].join("/"));
      expect(new Set(matrix).size).toBe(8);
      expect(scanPlan([id], false).map(j => j.theme)).toEqual(expect.arrayContaining(["light", "dark"]));
    }
    expect(scanPlan(undefined, false).some(j => j.touch)).toBe(true);
    expect(() => scanPlan(["pm", "missing"], false)).toThrow(/missing/);
    expect(() => scanPlan([], false)).toThrow();
  });
});
