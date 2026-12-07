import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sandboxAllowsNestedSandbox } from "../../../test/sandbox-probes.ts";
import { WIN32_MXC_UNAVAILABLE_PREFIX } from "../../shared/index.ts";
import {
  osSandboxAvailable,
  registerWin32MxcReadonlyProvider,
  resetOsSandboxCacheForTest,
  win32MxcReadonlyAvailable,
} from "../driver/write-scope.ts";
import { sideChatMemoryRootPath } from "../side-chat-memory.ts";
import { createWatchCommandRunner, watchSandboxLaunch } from "./launch.ts";
import type { WatchRunJob } from "./runner.ts";

const posixSandbox = (process.platform === "darwin" && sandboxAllowsNestedSandbox()) || (process.platform === "linux" && osSandboxAvailable("linux"));
const win32 = process.platform === "win32";

describe("S5.8: watch commands run read-only with the data directory out of reach", () => {
  let root: string;
  let dataDir: string;
  let project: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "agent-hub-watch-")));
    dataDir = join(root, "data");
    project = join(root, "project");
    mkdirSync(join(dataDir, "state"), { recursive: true });
    mkdirSync(project, { recursive: true });
    writeFileSync(join(dataDir, "state", "secret.txt"), "top-secret-token");
  });

  afterEach(() => {
    resetOsSandboxCacheForTest();
    rmSync(root, { recursive: true, force: true });
  });

  const job = (command: string, extra: Partial<WatchRunJob> = {}): WatchRunJob => ({
    watchId: 3, run: 1, command, cwd: project, timeoutMs: 20_000, signal: new AbortController().signal, ...extra,
  });

  it("refuses to run a command when the sandbox cannot be built", async () => {
    const run = createWatchCommandRunner({ dataDir, stateDir: join(dataDir, "state"), tagNonce: "test", sandboxAvailable: () => false });
    const result = await run(job("echo ok"));
    expect(result).toMatchObject({ kind: "error" });
    expect(result.kind === "error" ? result.reason : "").toMatch(/沙箱/u);
  });

  it.skipIf(win32)("macOS profile: everything is read-only except the private temp folder, and the data directory is unreadable", async () => {
    const tmp = join(root, "tmp");
    mkdirSync(tmp);
    const launch = await watchSandboxLaunch({ dataDir, stateDir: join(dataDir, "state"), tagNonce: "test", platform: "darwin", baseEnv: { SHELL: "/bin/sh" } }, { command: "gh pr checks 7", cwd: project }, tmp);
    expect(launch?.command).toBe("/usr/bin/sandbox-exec");
    const [flag, profile, ...rest] = launch!.args;
    expect(flag).toBe("-p");
    expect(profile).toContain("(deny file-write*)");
    expect(profile).toContain(`(allow file-write* (subpath "${tmp}"))`);
    expect(profile).not.toContain(`(allow file-write* (subpath "${project}"))`);
    expect(profile).toContain(`(deny file-read* (subpath "${dataDir}"))`);
    expect(profile).toContain(`(deny file-read* (subpath "${sideChatMemoryRootPath(join(dataDir, "state"))}"))`);
    expect(rest).toEqual(["/bin/sh", "-c", "gh pr checks 7"]);
  });

  it.skipIf(win32)("macOS profile: skips cwd secret glob scan and relies on Seatbelt regex rules to deny .env", async () => {
    const tmp = join(root, "tmp");
    mkdirSync(tmp);
    const envFile = join(project, ".env");
    writeFileSync(envFile, "TOP_SECRET_ENV=1");
    const launch = await watchSandboxLaunch(
      {
        dataDir, stateDir: join(dataDir, "state"), tagNonce: "test", platform: "darwin", baseEnv: { SHELL: "/bin/sh" },
        scanLimits: { maxEntries: 0, maxMs: -1 },
      },
      { command: "cat .env", cwd: project },
      tmp,
    );
    const profile = launch!.args[1]!;
    expect(profile).not.toContain(`(deny file-read* (subpath "${envFile}"))`);
    expect(profile).toContain('(deny file-read* (regex #"/\\.env$"))');
  });

  it.skipIf(win32)("Linux arguments: scans cwd secrets and masks .env with /dev/null", async () => {
    const tmp = join(root, "tmp");
    mkdirSync(tmp);
    const envFile = join(project, ".env");
    writeFileSync(envFile, "TOP_SECRET_ENV=1");
    const launch = await watchSandboxLaunch(
      { dataDir, stateDir: join(dataDir, "state"), tagNonce: "test", platform: "linux", baseEnv: { SHELL: "/bin/sh" } },
      { command: "true", cwd: project },
      tmp,
    );
    const args = launch!.args;
    expect(args.some((arg, i) => arg === "--ro-bind" && args[i + 1] === "/dev/null" && args[i + 2] === envFile)).toBe(true);
  });

  it.skipIf(win32)("classifies Linux scan timeouts as retryable while structural entry caps and missing sandboxes fail immediately", async () => {
    writeFileSync(join(project, ".env"), "SECRET=1");
    let clock = 1_000;
    const timeoutRun = createWatchCommandRunner({
      dataDir, stateDir: join(dataDir, "state"), tagNonce: "test", platform: "linux", sandboxAvailable: () => true,
      baseEnv: { SHELL: "/bin/sh" },
      scanLimits: { maxMs: 100, now: () => (clock += 200) },
    });
    const timeoutResult = await timeoutRun(job("true"));
    expect(timeoutResult).toMatchObject({ kind: "error", retryable: true });
    expect(timeoutResult.kind === "error" ? timeoutResult.reason : "").toMatch(/耗时超限/u);

    const entriesRun = createWatchCommandRunner({
      dataDir, stateDir: join(dataDir, "state"), tagNonce: "test", platform: "linux", sandboxAvailable: () => true,
      baseEnv: { SHELL: "/bin/sh" },
      scanLimits: { maxEntries: 0 },
    });
    const entriesResult = await entriesRun(job("true"));
    expect(entriesResult).toMatchObject({ kind: "error" });
    expect(entriesResult.kind === "error" ? entriesResult.retryable : true).toBeFalsy();
  });

  it.skipIf(win32)("Linux arguments: the root is bound read-only, only the temp folder is writable, and the data directory is masked", async () => {
    const tmp = join(root, "tmp");
    mkdirSync(tmp);
    const launch = await watchSandboxLaunch({ dataDir, stateDir: join(dataDir, "state"), tagNonce: "test", platform: "linux", baseEnv: { SHELL: "/bin/sh" } }, { command: "true", cwd: project }, tmp);
    const args = launch!.args;
    expect(args.slice(args.indexOf("--ro-bind"), args.indexOf("--ro-bind") + 3)).toEqual(["--ro-bind", "/", "/"]);
    const binds = args.flatMap((arg, i) => (arg === "--bind" ? [args[i + 1]] : []));
    expect(binds).toEqual([tmp]);
    expect(args).not.toContain("--unshare-net");
    expect(args.join(" ")).toContain(dataDir);
    expect(args.slice(-3)).toEqual(["/bin/sh", "-c", "true"]);
  });

  it.skipIf(win32)("home folder: the read-only Worker's credential list stays unreadable, except code host logins and the keychain they use", async () => {
    const tmp = join(root, "tmp");
    const home = join(root, "home");
    const codexHome = join(root, "codex-home");
    mkdirSync(tmp);
    mkdirSync(codexHome, { recursive: true });
    for (const dir of [".aws", ".ssh", ".claude", ".config/gh", "Library/Keychains"]) mkdirSync(join(home, dir), { recursive: true });
    const launch = await watchSandboxLaunch(
      { dataDir, stateDir: join(dataDir, "state"), tagNonce: "test", platform: "darwin", homeDir: home, baseEnv: { SHELL: "/bin/sh", CODEX_HOME: codexHome } },
      { command: "gh pr checks 7", cwd: project }, tmp,
    );
    const profile = launch!.args[1]!;
    for (const secret of [".aws", ".ssh", ".zsh_history", ".bash_history", ".claude/.credentials.json", ".codex/auth.json", ".netrc", ".config/gcloud"]) {
      expect(profile).toContain(`(deny file-read* (subpath "${join(home, secret)}"))`);
    }
    expect(profile).toContain(`(deny file-read* (subpath "${join(codexHome, "auth.json")}"))`);
    for (const login of [".config/gh", ".config/hub", ".git-credentials", "Library/Keychains"]) {
      expect(profile).not.toContain(`(subpath "${join(home, login)}")`);
    }
  });

  it("Windows without MXC: refuses with precise Chinese MXC diagnosis instead of swallowing into a generic error, and invokes onWin32MxcRejected", async () => {
    const tmp = join(root, "tmp");
    mkdirSync(tmp);
    registerWin32MxcReadonlyProvider({
      available: () => false,
      status: () => ({
        available: false,
        reason: "probe_failed",
        detail: "Build 19045 lacks ProcessContainer",
        warnings: [],
        nodeVersion: "24.21.0",
        checkedAt: 1,
      }),
      wrapReadonly: () => {
        throw new Error("must not run");
      },
    });
    const onWin32MxcRejected = vi.fn();
    const options = {
      dataDir,
      stateDir: join(dataDir, "state"),
      tagNonce: "test",
      platform: "win32" as const,
      sandboxAvailable: () => true,
      baseEnv: { ComSpec: "C:\\Windows\\System32\\cmd.exe" },
      onWin32MxcRejected,
    };
    expect(await watchSandboxLaunch(options, { command: "echo hi", cwd: project }, tmp)).toBeNull();
    const result = await createWatchCommandRunner(options)(job("echo hi"));
    expect(result).toMatchObject({ kind: "error" });
    const reason = result.kind === "error" ? result.reason : "";
    expect(reason).toContain(WIN32_MXC_UNAVAILABLE_PREFIX);
    expect(reason).toContain("Build 19045 lacks ProcessContainer");
    expect(reason).not.toContain("probe_failed");
    expect(onWin32MxcRejected).toHaveBeenCalledTimes(1);
    expect(onWin32MxcRejected).toHaveBeenCalledWith(expect.objectContaining({ reason: "probe_failed" }));
  });

  describe.runIf(win32)("on Windows", () => {
    it("a command runs only inside the MXC container and cannot write in the project folder", async () => {
      const run = createWatchCommandRunner({ dataDir, stateDir: join(dataDir, "state"), tagNonce: "test" });
      const result = await run(job("echo x> written.txt"));
      expect(existsSync(join(project, "written.txt"))).toBe(false);
      if (!win32MxcReadonlyAvailable()) {
        expect(result).toMatchObject({ kind: "error" });
        expect(result.kind === "error" ? result.reason : "").toMatch(/沙箱/u);
      }
    });
  });

  describe.skipIf(!posixSandbox)("inside the OS sandbox", () => {
    const runner = () => createWatchCommandRunner({ dataDir, stateDir: join(dataDir, "state"), tagNonce: "test" });

    it("runs in the project folder and returns the exit code and the output tail", async () => {
      expect(await runner()(job("pwd; echo checks-green"))).toEqual({ kind: "exited", exitCode: 0, outputTail: `${project}\nchecks-green` });
      expect(await runner()(job("echo not-yet; exit 3"))).toMatchObject({ kind: "exited", exitCode: 3, outputTail: "not-yet" });
    });

    it("cannot write in the project folder", async () => {
      const result = await runner()(job("echo x > written.txt"));
      expect(result).toMatchObject({ kind: "exited" });
      expect(result.kind === "exited" ? result.exitCode : 0).not.toBe(0);
      expect(existsSync(join(project, "written.txt"))).toBe(false);
    });

    it("cannot read the data directory", async () => {
      const result = await runner()(job(`cat ${join(dataDir, "state", "secret.txt")}`));
      expect(result.kind === "exited" ? result.exitCode : 0).not.toBe(0);
      expect(result.outputTail).not.toContain("top-secret-token");
    });

    it("cannot read project .env files", async () => {
      writeFileSync(join(project, ".env"), "WATCH_PROJECT_SECRET_VALUE");
      const result = await runner()(job("cat .env"));
      expect(result.kind === "exited" ? result.exitCode : 0).not.toBe(0);
      expect(result.outputTail).not.toContain("WATCH_PROJECT_SECRET_VALUE");
    });

    it("stops a command past its timeout and when aborted", async () => {
      expect(await runner()(job("sleep 30", { timeoutMs: 300 }))).toMatchObject({ kind: "timed_out" });
      const controller = new AbortController();
      const pending = runner()(job("sleep 30", { signal: controller.signal }));
      setTimeout(() => controller.abort(), 100);
      expect(await pending).toMatchObject({ kind: "stopped" });
    });

    it.skipIf(process.getuid?.() === 0)(
      "cleans up its private temp dir when the command leaves 0o100 and 0o500 subdirectories inside TMPDIR",
      async () => {
        const cmd =
          'mkdir -p "$TMPDIR/ro-100/leaf" "$TMPDIR/ro-500" && echo a > "$TMPDIR/ro-100/leaf/a" && echo b > "$TMPDIR/ro-500/b" && chmod 500 "$TMPDIR/ro-500" && chmod 100 "$TMPDIR/ro-100" && printf "%s" "$TMPDIR"';
        const result = await runner()(job(cmd));
        expect(result).toMatchObject({ kind: "exited", exitCode: 0 });
        const createdTmp = result.kind === "exited" ? result.outputTail.trim() : "";
        expect(createdTmp).toContain("bellwood-watch-");
        expect(existsSync(createdTmp)).toBe(false);
      },
    );
  });
});
