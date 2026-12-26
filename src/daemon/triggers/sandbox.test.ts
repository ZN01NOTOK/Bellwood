import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sandboxAllowsNestedSandbox } from "../../../test/sandbox-probes.ts";
import { WIN32_MXC_UNAVAILABLE_PREFIX } from "../../shared/index.ts";
import { TRIGGER_CHECK_TIMEOUT_MS } from "../../shared/limits.ts";
import {
  osSandboxAvailable,
  registerWin32MxcReadonlyProvider,
  resetOsSandboxCacheForTest,
  win32MxcReadonlyAvailable,
  type SecretScanLimits,
} from "../driver/write-scope.ts";
import { sideChatMemoryRootPath } from "../side-chat-memory.ts";
import { createCheckLauncher } from "./check-process.ts";
import { checkInput } from "./check-protocol.ts";
import { createTriggerLauncher, type TriggerJob } from "./launch.ts";
import { isTransientLaunchError, triggerSandboxLaunch } from "./sandbox.ts";

const posixSandbox = (process.platform === "darwin" && sandboxAllowsNestedSandbox()) || (process.platform === "linux" && osSandboxAvailable("linux"));
const win32 = process.platform === "win32";

describe("trigger commands run read-only with the data directory out of reach", () => {
  let root: string;
  let dataDir: string;
  let project: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "agent-hub-trigger-")));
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

  const job = (command: string, extra: Partial<TriggerJob> = {}): TriggerJob => ({
    id: 3, command, cwd: project, signal: new AbortController().signal, onLine: () => {}, ...extra,
  });

  it("refuses to run a command when the sandbox cannot be built", async () => {
    const run = createTriggerLauncher({ dataDir, stateDir: join(dataDir, "state"), tagNonce: "test", sandboxAvailable: () => false });
    await expect(run(job("echo ok"))).rejects.toThrow(/沙箱/u);
  });

  it("refuses to run without a main folder or when it is gone", async () => {
    const run = createTriggerLauncher({ dataDir, stateDir: join(dataDir, "state"), tagNonce: "test", sandboxAvailable: () => true });
    await expect(run(job("echo ok", { cwd: null }))).rejects.toThrow(/没有主文件夹/u);
    await expect(run(job("echo ok", { cwd: join(root, "moved") }))).rejects.toThrow(/主文件夹不存在/u);
  });

  it.skipIf(win32)("macOS profile: everything is read-only except the private temp folder, and the data directory is unreadable", async () => {
    const tmp = join(root, "tmp");
    mkdirSync(tmp);
    const launch = await triggerSandboxLaunch({ dataDir, stateDir: join(dataDir, "state"), tagNonce: "test", platform: "darwin", baseEnv: { SHELL: "/bin/sh" } }, { command: "gh pr checks 7", cwd: project }, tmp);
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
    const launch = await triggerSandboxLaunch(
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
    const launch = await triggerSandboxLaunch(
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
    const launchWith = (scanLimits: SecretScanLimits) =>
      createTriggerLauncher({
        dataDir, stateDir: join(dataDir, "state"), tagNonce: "test", platform: "linux", sandboxAvailable: () => true,
        baseEnv: { SHELL: "/bin/sh" }, scanLimits,
      })(job("true")).then(() => null, (error: unknown) => error);

    const timeout = await launchWith({ maxMs: 100, now: () => (clock += 200) });
    expect(String(timeout)).toMatch(/耗时超限/u);
    expect(isTransientLaunchError(timeout)).toBe(true);
    const entries = await launchWith({ maxEntries: 0 });
    expect(entries).toBeInstanceOf(Error);
    expect(isTransientLaunchError(entries)).toBe(false);
    expect(isTransientLaunchError(Object.assign(new Error("x"), { code: "EMFILE" }))).toBe(true);
  });

  it.skipIf(win32)("Linux arguments: the root is bound read-only, only the temp folder is writable, and the data directory is masked", async () => {
    const tmp = join(root, "tmp");
    mkdirSync(tmp);
    const launch = await triggerSandboxLaunch({ dataDir, stateDir: join(dataDir, "state"), tagNonce: "test", platform: "linux", baseEnv: { SHELL: "/bin/sh" } }, { command: "true", cwd: project }, tmp);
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
    const launch = await triggerSandboxLaunch(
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
    expect(await triggerSandboxLaunch(options, { command: "echo hi", cwd: project }, tmp)).toBeNull();
    const reason = await createTriggerLauncher(options)(job("echo hi")).then(() => "", String);
    expect(reason).toContain(WIN32_MXC_UNAVAILABLE_PREFIX);
    expect(reason).toContain("Build 19045 lacks ProcessContainer");
    expect(reason).not.toContain("probe_failed");
    expect(onWin32MxcRejected).toHaveBeenCalledTimes(1);
    expect(onWin32MxcRejected).toHaveBeenCalledWith(expect.objectContaining({ reason: "probe_failed" }));
  });

  describe.runIf(win32)("on Windows", () => {
    it("a command runs only inside the MXC container and cannot write in the project folder", async () => {
      const run = createTriggerLauncher({ dataDir, stateDir: join(dataDir, "state"), tagNonce: "test" });
      const error = await run(job("echo x> written.txt")).then(() => null, String);
      expect(existsSync(join(project, "written.txt"))).toBe(false);
      if (!win32MxcReadonlyAvailable()) {
        expect(error).toMatch(/沙箱/u);
      }
    });

    it("passes Unicode arguments and UTF-8 JSON through MXC or rejects the check without a fallback", async () => {
      const available = win32MxcReadonlyAvailable();
      const onWin32MxcRejected = vi.fn();
      const run = createCheckLauncher({
        dataDir, stateDir: join(dataDir, "state"), tagNonce: "test", homeDir: root, onWin32MxcRejected,
        baseEnv: {
          PATH: [dirname(process.execPath), process.env.PATH].join(";"), PATHEXT: process.env.PATHEXT,
          SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec, ProgramFiles: process.env.ProgramFiles,
          HOME: root, USERPROFILE: root, HUB_TOKEN: "secret", OPENAI_API_KEY: "secret", CUSTOM_PASSWORD: "secret",
        },
      });
      writeFileSync(join(project, "check.cjs"), `
        const fs = require("node:fs");
        const { version, event } = JSON.parse(fs.readFileSync(0, "utf8"));
        if (process.argv[2] !== "核对" || version !== 1 || event.role !== "检查员" || event.messageId !== 2) process.exit(1);
        if (process.env.HUB_TOKEN || process.env.OPENAI_API_KEY || process.env.CUSTOM_PASSWORD) process.exit(2);
        try { fs.writeFileSync("forbidden", "write"); process.exit(3); } catch {}
        try { fs.readFileSync("../data/state/secret.txt"); process.exit(4); } catch {}
        fs.writeFileSync(require("node:path").join(process.env.TMPDIR, "ok"), "test");
        console.log(JSON.stringify({ result: "match", evidence: event.role }));
      `);
      const input = checkInput({
        event: { kind: "report", workerId: 1, messageId: 2, role: "检查员", status: "done", groupId: 3, prUrl: null, reportedCommit: null },
        history: null,
      });
      const result = await run({ ...job("node check.cjs 核对"), input, current: () => true });
      expect(existsSync(join(project, "forbidden"))).toBe(false);
      if (!available) {
        expect(onWin32MxcRejected).toHaveBeenCalledOnce();
        expect(result).toEqual({ result: "failed", reason: "launch" });
        return;
      }
      expect(onWin32MxcRejected).not.toHaveBeenCalled();
      expect(result).toEqual({ result: "match", evidence: "检查员" });
    }, TRIGGER_CHECK_TIMEOUT_MS + 5000);
  });

  describe.skipIf(!posixSandbox)("inside the OS sandbox", () => {
    const run = async (command: string, extra: Partial<TriggerJob> = {}) => {
      const lines: string[] = [];
      const launch = createTriggerLauncher({ dataDir, stateDir: join(dataDir, "state"), tagNonce: "test" });
      const { code } = await launch(job(command, { onLine: (line) => lines.push(line), ...extra }));
      return { code, lines };
    };

    it("runs in the project folder and returns the exit code and the output lines", async () => {
      expect(await run("pwd; echo checks-green")).toEqual({ code: 0, lines: [project, "checks-green"] });
      expect(await run("echo not-yet; exit 3")).toEqual({ code: 3, lines: ["not-yet"] });
    });

    it("cannot write in the project folder", async () => {
      expect((await run("echo x > written.txt")).code).not.toBe(0);
      expect(existsSync(join(project, "written.txt"))).toBe(false);
    });

    it("cannot read the data directory", async () => {
      const result = await run(`cat ${join(dataDir, "state", "secret.txt")}`);
      expect(result.code).not.toBe(0);
      expect(result.lines.join("\n")).not.toContain("top-secret-token");
    });

    it("cannot read project .env files", async () => {
      writeFileSync(join(project, ".env"), "PROJECT_SECRET_VALUE");
      const result = await run("cat .env");
      expect(result.code).not.toBe(0);
      expect(result.lines.join("\n")).not.toContain("PROJECT_SECRET_VALUE");
    });

    it("stops a command when aborted", async () => {
      const controller = new AbortController();
      const pending = run("sleep 30", { signal: controller.signal });
      setTimeout(() => controller.abort(), 100);
      expect((await pending).code).not.toBe(0);
    });

    it.skipIf(process.getuid?.() === 0)(
      "cleans up its private temp dir when the command leaves 0o100 and 0o500 subdirectories inside TMPDIR",
      async () => {
        const result = await run(
          'mkdir -p "$TMPDIR/ro-100/leaf" "$TMPDIR/ro-500" && echo a > "$TMPDIR/ro-100/leaf/a" && echo b > "$TMPDIR/ro-500/b" && chmod 500 "$TMPDIR/ro-500" && chmod 100 "$TMPDIR/ro-100" && printf "%s" "$TMPDIR"',
        );
        expect(result.code).toBe(0);
        expect(result.lines[0]).toContain("bellwood-trigger-");
        expect(existsSync(result.lines[0]!)).toBe(false);
      },
    );
  });
});
