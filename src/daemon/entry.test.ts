// 守护进程启动失败时终端上看到什么（entry.ts）：已知的码一句话 + hint，不认识的一句话 + 日志路径，堆栈只进日志。
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { arch, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readJsonLog } from "../../test/append-log.ts";
import { writeExecutableNodeScript, wrapScriptAsPlatformCli } from "../../test/fake-cli-shim.ts";
import { FAKE_CLAUDE } from "./driver/test-helpers.ts";
import {
  buildSupervisorHarnessSwiftSource, MACOS_SUPERVISOR_TEST_TIMEOUT_MS, runTrackedSupervisorHarness, writeFastSupervisorContract,
} from "../../test/macos-supervisor-harness.ts";
import { LOCAL_ERRORS } from "../shared/errors.ts";
import { API_PATHS, CREDENTIAL_REVISION_CACHE_TTL_MS, DAEMON_LOG_MAX_BYTES, ENV_HOME, ENV_PORT, LOG_PREFIX, RELAUNCH_NOTE, VENDOR_LIST } from "../shared/index.ts";
import { PARENT_SESSION_ENV } from "./driver/protocol.ts";
import { resolveHubPaths } from "../shared/paths.ts";
import { startDaemon, type RunningDaemon } from "./daemon.ts";
import { DESKTOP_CONTRACT, reportFatalError, reportStartupFailure, runDaemonProcess } from "./entry.ts";
import { createStagedWebBuild } from "./self-reload.ts";


describe("守护进程启动失败：终端上的输出", () => {
  let dir: string;
  let userHome: string;
  const harnessCleanups: (() => Promise<void>)[] = [];
  const running: RunningDaemon[] = [];
  const spawnedChildren: ChildProcess[] = [];
  let errors: string[];
  let logs: string[];

  const envOf = (name: string, port: string): Record<string, string | undefined> => {
    const env: Record<string, string | undefined> = {};
    for (const [key, value] of Object.entries(process.env)) if (!PARENT_SESSION_ENV.includes(key)) env[key] = value;
    env[ENV_HOME] = join(dir, name);
    env[ENV_PORT] = port;
    for (const { id, cli } of VENDOR_LIST) env[cli.envVar] = join(dir, `missing-${id}`);
    return env;
  };
  const home = (name: string) => join(dir, name);

  beforeEach(() => {
    dir = mkdtempSync(join(existsSync("/tmp") ? "/tmp" : tmpdir(), "ah-entry-"));
    userHome = join(dir, "user");
    mkdirSync(userHome);
    errors = [];
    logs = [];
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => void errors.push(args.map(String).join(" ")));
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => void logs.push(args.map(String).join(" ")));
  });

  afterEach(async () => {
    process.exitCode = undefined;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    for (const cleanup of harnessCleanups.splice(0)) await cleanup();
    for (const child of spawnedChildren.splice(0)) {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
        try {
          child.kill("SIGKILL");
        } catch {
        }
        await Promise.race([exited, new Promise<void>((resolve) => setTimeout(resolve, 2_000))]);
      }
    }
    for (const daemon of running.splice(0)) await daemon.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  it("does not launch inherited vendor executables during startup", async () => {
    const marker = join(dir, "vendor-launched");
    for (const { id, cli } of VENDOR_LIST) {
      const path = writeExecutableNodeScript(join(dir, id),
        `require("node:fs").appendFileSync(${JSON.stringify(marker)}, ${JSON.stringify(id + "\n")});`,
      );
      vi.stubEnv(cli.envVar, path);
    }
    const daemon = await startDaemon({ userHome, env: envOf("no-vendors", "0"), log: () => {} });
    running.push(daemon);
    const login = await fetch(daemon.url, { redirect: "manual" });
    const headers = { cookie: login.headers.get("set-cookie")?.split(";", 1)[0] ?? "" };
    const response = await fetch(new URL(API_PATHS.quota, daemon.url), { headers });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ groups: [], vendors: [] });
    expect(existsSync(marker) ? readFileSync(marker, "utf8") : "").toBe("");
  });

  it("serves the successful staged build after an external restart", async () => {
    const env = envOf("reload-build", "0");
    const staticDir = join(dir, "web");
    const index = join(staticDir, "index.html");
    mkdirSync(staticDir);
    writeFileSync(index, "old web");
    writeFileSync(join(dir, "package.json"), "{}");
    writeFileSync(join(dir, "build.mjs"), `
      import { mkdirSync, writeFileSync } from "node:fs";
      import { join } from "node:path";
      const out = process.argv[process.argv.indexOf("--outDir") + 1];
      mkdirSync(out, { recursive: true });
      writeFileSync(join(out, "index.html"), "new web");
    `);
    const options = { userHome, env, staticDir, onSelfReload: () => {}, log: () => {} };
    const first = await startDaemon(options);
    running.push(first);
    const build = createStagedWebBuild({
      repoDir: dir, staticDir, logPath: join(dir, "build.log"), command: `${JSON.stringify(process.execPath)} build.mjs`,
    });
    expect(await build?.build(new AbortController().signal)).toEqual({ ok: true });
    expect(readFileSync(index, "utf8")).toBe("old web");
    await first.stop();

    const second = await startDaemon(options);
    running.push(second);
    expect(readFileSync(index, "utf8")).toBe("new web");
    const page = await fetch(new URL("/", second.url));
    expect(await page.text()).toBe("new web");
  });

  it("同一个端口起两个守护进程：终端上只有一句话加 hint，没有堆栈、没有英文异常", async () => {
    const first = await startDaemon({ userHome, env: envOf("first", "0"), log: () => {} });
    running.push(first);

    await runDaemonProcess({ userHome, env: envOf("second", String(first.port)) });

    expect(process.exitCode).toBe(1);
    expect(logs).toEqual([]);
    // 启动过程中的进度行（第一次启动、没找到网页文件……）不算；失败的是最后一行，只有这一句话
    expect(errors.at(-1)).toBe(`${LOG_PREFIX} ${LOCAL_ERRORS.port_in_use.text}（${first.port}）。${LOCAL_ERRORS.port_in_use.hint}`);
    const terminal = errors.join("\n");
    expect(terminal).not.toMatch(/EADDRINUSE|listen|Error|\n\s+at /);
    // 堆栈和原文写进日志
    const log = readFileSync(join(home("second"), "state", "logs", "daemon.log"), "utf8");
    expect(log).toContain("EADDRINUSE");
    expect(log).toMatch(/\n\s+at /);
  });

  it("AGENT_HUB_PORT=abc：中文，写出填的是什么，不是英文异常", async () => {
    await runDaemonProcess({ userHome, env: envOf("bad", "abc") });

    expect(process.exitCode).toBe(1);
    expect(errors).toEqual([`${LOG_PREFIX} ${LOCAL_ERRORS.bad_port.text}（现在是 abc）。${LOCAL_ERRORS.bad_port.hint}`]);
    expect(errors.join("\n")).not.toMatch(/must be|Error|\n\s+at /);
  });

  it("已经有守护进程在跑：一句话，不再启动第二个", async () => {
    const env = envOf("same", "0");
    running.push(await startDaemon({ userHome, env, log: () => {} }));
    await runDaemonProcess({ userHome, env });

    expect(process.exitCode).toBe(1);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(new RegExp(`^${LOG_PREFIX} 已有守护进程在跑（进程号 \\d+），不再启动第二个。$`));
  });

  it("不认识的异常：一句话 + 详情在哪个日志，堆栈和原文只进日志", () => {
    const paths = resolveHubPaths({ [ENV_HOME]: join(dir, "odd") }, userHome);
    const error = new Error("ENOTDIR: not a directory, open '/x/y'");
    reportStartupFailure(error, paths);

    const logPath = join(paths.logsDir, "daemon.log");
    expect(errors).toEqual([`${LOG_PREFIX} 启动失败了，出了意外的错。详情在 ${logPath}`]);
    expect(errors.join("\n")).not.toMatch(/ENOTDIR|Error|\n\s+at /);
    const log = readFileSync(logPath, "utf8");
    expect(log).toContain("ENOTDIR: not a directory");
    expect(log).toMatch(/\n\s+at /);
  });

  it("不认识的异常、日志也写不进去：说日志没写成，不假装有日志", () => {
    const blocked = join(dir, "blocked");
    writeFileSync(blocked, "是个文件，不是目录");
    const paths = resolveHubPaths({ [ENV_HOME]: blocked }, userHome);
    reportStartupFailure(new Error("boom"), paths);
    expect(errors).toEqual([`${LOG_PREFIX} 启动失败了，出了意外的错，日志也没写成。`]);
  });

  it("运行中 uncaughtException / unhandledRejection：把完整错误写进 daemon.log 和标准错误", () => {
    const paths = resolveHubPaths({ [ENV_HOME]: join(dir, "fatal") }, userHome);
    const lines: string[] = [];
    reportFatalError(new Error("fatal-boom"), "uncaughtException", paths, (line) => lines.push(line));
    reportFatalError(new Error("reject-boom"), "unhandledRejection", paths, (line) => lines.push(line));

    const logPath = join(paths.logsDir, "daemon.log");
    const log = readFileSync(logPath, "utf8");
    expect(log).toContain("未捕获异常 (uncaughtException)");
    expect(log).toContain("fatal-boom");
    expect(log).toContain("未处理的 Promise 拒绝 (unhandledRejection)");
    expect(log).toContain("reject-boom");
    expect(lines[0]).toContain("fatal-boom");
    expect(lines[1]).toContain("reject-boom");
  });

  it("子进程中触发 uncaughtException / unhandledRejection：写完日志后以退出码 1 退出，不吞错继续跑", async () => {
    for (const kind of ["uncaughtException", "unhandledRejection"] as const) {
      const subHome = home(`sub-${kind}`);
      const script = `
        import { runDaemonProcess } from "./src/daemon/entry.ts";
        await runDaemonProcess({
          userHome: ${JSON.stringify(userHome)},
        });
        if (${JSON.stringify(kind)} === "uncaughtException") {
          setImmediate(() => { throw new Error("crash-by-uncaught"); });
        } else {
          setImmediate(() => { Promise.reject(new Error("crash-by-rejection")); });
        }
      `;
      const result = await new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
        const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
          cwd: process.cwd(),
          env: envOf(`sub-${kind}`, "0"),
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stderr = "";
        child.stderr.on("data", (chunk: Buffer) => {
          stderr += chunk.toString("utf8");
        });
        child.on("error", reject);
        child.on("exit", (code) => resolve({ code, stderr }));
      });

      expect(result.code).toBe(1);
      // 先正常关机再退出（不是直接 process.exit 留下子进程）
      expect(result.stderr).toContain("先正常关机再退出");
      const expectedMsg = kind === "uncaughtException" ? "crash-by-uncaught" : "crash-by-rejection";
      expect(result.stderr).toContain(expectedMsg);
      // 最后一行是一句话摘要（Mac 应用取标准错误最后一行做菜单里的崩溃原因，关机日志排在错误详情后面）
      expect(result.stderr.trimEnd().split("\n").at(-1)).toBe(`${LOG_PREFIX} 因 ${kind} 退出：Error: ${expectedMsg}`);
      const log = readFileSync(join(subHome, "state", "logs", "daemon.log"), "utf8");
      expect(log).toContain(expectedMsg);
      expect(log).toContain(kind);
    }
  });

  it("关机过程中又抛异常：两条都记日志，关机走完，退出码 1，不半路退出", async () => {
    const subHome = home("sub-double");
    const script = `
      import { runDaemonProcess } from "./src/daemon/entry.ts";
      await runDaemonProcess({
        userHome: ${JSON.stringify(userHome)},
      });
      setImmediate(() => {
        setImmediate(() => { throw new Error("second-during-shutdown"); });
        throw new Error("first-fatal");
      });
    `;
    const result = await new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
      const child = spawn(process.execPath, ["--input-type=module", "-e", script], { cwd: process.cwd(), env: envOf("sub-double", "0"), stdio: ["ignore", "pipe", "pipe"] });
      let stderr = "";
      child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
      child.on("error", reject);
      child.on("exit", (code) => resolve({ code, stderr }));
    });
    expect(result.code).toBe(1);
    const log = readFileSync(join(subHome, "state", "logs", "daemon.log"), "utf8");
    expect(log).toContain("first-fatal");
    expect(log).toContain("second-during-shutdown");
    expect(result.stderr.match(/先正常关机再退出/g)).toHaveLength(1);
  });

  it.skipIf(process.platform === "win32")("installs SIGINT and SIGTERM handlers before printing the login link, so a SIGTERM sent on readiness shuts down cleanly", async () => {
    const script = `
      import { runDaemonProcess } from "./src/daemon/entry.ts";
      const log = console.log;
      console.log = (...args) => {
        if (args.join(" ").includes("/auth?token=")) {
          log("signal-listeners:" + process.listenerCount("SIGTERM") + "," + process.listenerCount("SIGINT"));
        }
        log(...args);
      };
      await runDaemonProcess({ userHome: ${JSON.stringify(userHome)} });
    `;
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], { cwd: process.cwd(), env: envOf("sub-ready-signal", "0"), stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
      child.on("exit", (code, signal) => resolve({ code, signal })),
    );
    await new Promise<void>((resolve, reject) => {
      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
        if (child.signalCode === null && !child.killed && /\/auth\?token=/.test(stdout)) {
          child.kill("SIGTERM");
          resolve();
        }
      });
      void exited.then(() => reject(new Error(`daemon exited before printing the login link: ${stderr}`)));
    });

    expect(/signal-listeners:(\d+),(\d+)/.exec(stdout)?.slice(1).map(Number)).toEqual([1, 1]);
    expect(await exited).toEqual({ code: 0, signal: null });
    const { uiTokenFile } = resolveHubPaths(envOf("sub-ready-signal", "0"), userHome);
    expect(stdout).toContain(`/auth?token=<令牌>，令牌在 ${uiTokenFile}`);
    expect(stdout).not.toContain(readFileSync(uiTokenFile, "utf8").trim());
  }, 30_000);

  it("热重启全链路：有外壳监管时经 POST /api/self-reload 登记，全库空闲静默后正常关机、以 reloadExitCode 退出；没有监管回 409", async () => {
    const run = async (name: string, supervised: boolean) => {
      const env = envOf(name, "0");
      delete env[DESKTOP_CONTRACT.supervisedEnv];
      delete env.INVOCATION_ID;
      if (supervised) env[DESKTOP_CONTRACT.supervisedEnv] = "test";
      const script = `
        import { runDaemonProcess } from "./src/daemon/entry.ts";
        await runDaemonProcess({ userHome: ${JSON.stringify(userHome)} });
        // 守护进程的子进程（agent）拿不到监管标识
        console.log("child-env:" + (process.env[${JSON.stringify(DESKTOP_CONTRACT.supervisedEnv)}] ?? "none"));
      `;
      const child = spawn(process.execPath, ["--input-type=module", "-e", script], { cwd: process.cwd(), env, stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
      const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
      const url = await new Promise<URL>((resolve, reject) => {
        child.stdout.on("data", (chunk: Buffer) => {
          stdout += chunk.toString("utf8");
          const match = /(http:\/\/127\.0\.0\.1:\d+)\/auth\?token=/.exec(stdout);
          if (match) resolve(new URL(match[1]!));
        });
        void exited.then(() => reject(new Error(`daemon exited early: ${stderr}`)));
      });
      const origin = url.origin;
      const auth = await fetch(`${origin}/auth`, {
        method: "POST",
        headers: { "content-type": "application/json", origin },
        body: JSON.stringify({ token: readFileSync(resolveHubPaths(env, userHome).uiTokenFile, "utf8").trim() }),
      });
      const cookie = (auth.headers.get("set-cookie") ?? "").split(";")[0]!;
      const res = await fetch(`${origin}/api/self-reload`, {
        method: "POST",
        headers: { "content-type": "application/json", origin, cookie },
        body: "{}",
      });
      return { child, exited, res, stdout: () => stdout, stderr: () => stderr };
    };

    const unsupervised = await run("sub-no-supervisor", false);
    expect(unsupervised.res.status).toBe(409);
    unsupervised.child.kill("SIGTERM");
    expect(await unsupervised.exited).toBe(0);

    const supervised = await run("sub-supervised", true);
    expect(supervised.res.status).toBe(200);
    expect(((await supervised.res.json()) as { text: string }).text).toContain("已登记热重启");
    expect(await supervised.exited).toBe(DESKTOP_CONTRACT.reloadExitCode);
    expect(supervised.stdout()).toContain("child-env:none");
    expect(supervised.stderr()).toContain("全库空闲，开始热重启");
    expect(supervised.stderr()).toContain("交给外壳热重启");
  }, 30_000);

  it("daemon.log 超过上限：改名成 .1 再写，磁盘上最多两份", () => {
    const paths = resolveHubPaths({ [ENV_HOME]: join(dir, "rotate") }, userHome);
    mkdirSync(paths.logsDir, { recursive: true });
    const file = join(paths.logsDir, "daemon.log");
    writeFileSync(file, "x".repeat(DAEMON_LOG_MAX_BYTES + 1));
    reportFatalError(new Error("after-rotate"), "uncaughtException", paths, () => {});
    expect(readFileSync(`${file}.1`, "utf8").length).toBe(DAEMON_LOG_MAX_BYTES + 1);
    const fresh = readFileSync(file, "utf8");
    expect(fresh).toContain("after-rotate");
    expect(fresh.length).toBeLessThan(DAEMON_LOG_MAX_BYTES);
  });

  it.skipIf(process.platform !== "darwin")(
    "macOS DaemonSupervisor：kill -9 自动拉起、用户点重启不计入崩溃、连续崩溃 5 次停止重试并更新菜单栏状态",
    async ({ signal }) => {
      const freePort = await new Promise<number>((resolve, reject) => {
        const srv = createServer();
        srv.listen(0, "127.0.0.1", () => {
          const addr = srv.address();
          const port = typeof addr === "object" && addr ? addr.port : 0;
          srv.close((err) => (err ? reject(err) : resolve(port)));
        });
      });

      const crashEntryPath = join(dir, "crash-daemon.ts");
      writeFileSync(
        crashEntryPath,
        `console.error("Fatal: simulated database corruption");\nprocess.exit(1);\n`,
      );

      const external = await startDaemon({ userHome, env: envOf("ext", "0"), log: () => {} });
      running.push(external);

      const swiftMainPath = join(dir, "main.swift");
      const binPath = join(dir, "supervisor-harness");
      const repoRoot = process.cwd();

      writeFileSync(swiftMainPath, buildSupervisorHarnessSwiftSource());

      const targetArch = arch() === "arm64" ? "arm64" : "x86_64";
      execFileSync(
        "/usr/bin/swiftc",
        [
          "-target",
          `${targetArch}-apple-macos13.0`,
          "-framework",
          "AppKit",
          join(repoRoot, "apps/macos/DaemonSupervisor.swift"),
          join(repoRoot, "apps/macos/DesktopLog.swift"),
          join(repoRoot, "apps/macos/StatusBarController.swift"),
          swiftMainPath,
          "-o",
          binPath,
        ],
        { stdio: "pipe" },
      );

      const supHome = home("macos-sup");
      const res = await runTrackedSupervisorHarness({
        binPath,
        args: [crashEntryPath, String(external.port), String(freePort)],
        env: {
          ...envOf("macos-sup", String(freePort)),
          AGENT_HUB_REPO_DIR: repoRoot,
          AGENT_HUB_NODE: process.execPath,
        },
        contractPath: writeFastSupervisorContract(dir),
        signal,
        registerCleanup: (fn) => harnessCleanups.push(fn),
      });

      // 外部守护进程未受 stopIfOwned 影响，仍在正常响应
      const extResp = await fetch(`http://127.0.0.1:${external.port}/api/auth/status`);
      expect(extResp.status).toBeGreaterThan(0);

      expect(res.pid1).toBeGreaterThan(0);
      expect(res.pid2).toBeGreaterThan(0);
      expect(res.pid2).not.toBe(res.pid1);
      expect(res.pid3).toBeGreaterThan(0);
      expect(res.pid3).not.toBe(res.pid2);
      expect(res.crashedPids.length).toBe(6);

      // 1. kill -9 后自动重启，且菜单栏保留上次崩溃时间与原因
      expect(res.restartingSummaryAfterKill9).toContain("Daemon exited unexpectedly");
      expect(res.crashTitleAfterKill9).toContain("signal 9 (SIGKILL)");
      expect(res.runningSummaryAfterAutoRestart).toBe("Daemon running");
      expect(res.crashVisibleAfterAutoRestart).toBe(true);

      // 2. 用户点重启不计入崩溃（crashCount 清零，上次崩溃记录不被 SIGTERM 覆盖）
      expect(res.crashCountAfterManualRestart).toBe(0);
      expect(res.crashTitleAfterManualRestart).toBe(res.crashTitleAfterKill9);

      // 3. 连续崩溃 5 次后停止重试，菜单栏显示失败状态及包含 stderr 的原因
      expect(res.pidAfterFailed ?? null).toBeNull();
      expect(res.failedSummaryTitle).toBe("Daemon stopped after 5 crashes");
      expect(res.failedButtonTitle).toBe(" !");
      expect(res.failedLastCrashTitle).toContain("exit code 1 (Fatal: simulated database corruption)");

      // 4. desktop-daemon.log 包含信号、退出码、stderr 最后几行和停止重试说明
      const desktopLog = readFileSync(join(supHome, "state", "logs", "desktop-daemon.log"), "utf8");
      expect(desktopLog).not.toContain(readFileSync(join(supHome, "state", "ui-token"), "utf8").trim());
      expect(statSync(join(supHome, "state", "logs")).mode & 0o777).toBe(0o700);
      expect(statSync(join(supHome, "state", "logs", "desktop-daemon.log")).mode & 0o777).toBe(0o600);
      expect(desktopLog).toContain(`Daemon (PID ${res.pid1}) exited unexpectedly: signal 9 (SIGKILL)`);
      expect(desktopLog).not.toContain(`Daemon (PID ${res.pid2}) exited unexpectedly`);
      expect(desktopLog).toContain("Fatal: simulated database corruption");
      expect(desktopLog).toContain("5 crashes within 60s; automatic restarts stopped");

      // 5. 确认测试拉起的所有后台进程均已退出
      for (const pid of new Set([res.pid1, res.pid2, res.pid3, ...res.crashedPids])) {
        expect(() => process.kill(pid, 0)).toThrow();
      }
      console.info("SUPERVISOR_TEST_PIDS:", JSON.stringify({ pid1: res.pid1, pid2: res.pid2, pid3: res.pid3, crashedPids: res.crashedPids }));
    },
    MACOS_SUPERVISOR_TEST_TIMEOUT_MS,
  );

  it("sets exitCode 1 without throwing when console.error throws EPIPE during startup failure", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {
      throw Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
    });
    await expect(runDaemonProcess({ userHome, env: envOf("startup-epipe", "abc") })).resolves.toBeUndefined();
    expect(process.exitCode).toBe(1);
  });

  it.skipIf(process.platform === "win32")("stays alive and shuts down cleanly on SIGTERM after stderr pipe breaks", async () => {
    const subHome = home("sub-broken-stderr");
    const script = `
      import { createInterface } from "node:readline";
      import { runDaemonProcess } from "./src/daemon/entry.ts";
      await runDaemonProcess({ userHome: ${JSON.stringify(userHome)} });
      console.error("stderr-ready");
      const rl = createInterface({ input: process.stdin });
      rl.on("line", (line) => {
        if (line !== "burst-stderr") return;
        let step = 0;
        const next = () => {
          console.error("stderr-after-close-" + step);
          if (++step < 4) setTimeout(next, 25);
          else console.log("burst-stderr-done");
        };
        next();
      });
    `;
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
      cwd: process.cwd(),
      env: envOf("sub-broken-stderr", "0"),
      stdio: ["pipe", "pipe", "pipe"],
    });
    spawnedChildren.push(child);

    let stdout = "";
    let stderr = "";
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
      child.once("exit", (code, signal) => resolve({ code, signal })),
    );
    const ready = await new Promise<URL>((resolve, reject) => {
      let url: URL | undefined;
      let sawStderr = false;
      const check = () => {
        if (url && sawStderr) resolve(url);
      };
      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
        const match = /(http:\/\/127\.0\.0\.1:\d+)\/auth\?token=/.exec(stdout);
        if (match) {
          url = new URL(match[1]!);
          check();
        }
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
        if (stderr.includes("stderr-ready")) {
          sawStderr = true;
          check();
        }
      });
      void exited.then(({ code, signal }) => reject(new Error(`daemon exited before ready (code=${code}, signal=${signal}): ${stderr}`)));
    });

    const stderrClosed = new Promise<void>((resolve) => child.stderr.once("close", resolve));
    child.stderr.destroy();
    await stderrClosed;

    const burstDone = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        const logPath = join(subHome, "state", "logs", "daemon.log");
        const logSize = existsSync(logPath) ? readFileSync(logPath, "utf8").length : 0;
        reject(new Error(`daemon failed to finish stderr burst within 3s (daemon.log bytes=${logSize})`));
      }, 3_000);
      const onStdout = (chunk: Buffer) => {
        if (chunk.toString("utf8").includes("burst-stderr-done") || stdout.includes("burst-stderr-done")) {
          clearTimeout(timer);
          child.stdout.off("data", onStdout);
          resolve();
        }
      };
      child.stdout.on("data", onStdout);
      void exited.then(({ code, signal }) => {
        clearTimeout(timer);
        reject(new Error(`daemon exited unexpectedly after stderr broke (code=${code}, signal=${signal})`));
      });
    });

    child.stdin.write("burst-stderr\n");
    await burstDone;

    const health = await fetch(`${ready.origin}/api/auth/status`, { signal: AbortSignal.timeout(3_000) });
    expect(health.status).toBe(200);
    const logPath = join(subHome, "state", "logs", "daemon.log");
    expect(existsSync(logPath) ? readFileSync(logPath, "utf8") : "").not.toContain("EPIPE");

    child.stdin.end();
    child.kill("SIGTERM");
    const stopResult = await Promise.race([
      exited,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("daemon ignored SIGTERM after stderr broke")), 5_000)),
    ]);
    expect(stopResult).toEqual({ code: 0, signal: null });
  }, 20_000);

  it.skipIf(process.platform === "win32")("stays alive and shuts down cleanly on SIGTERM after stdout pipe breaks", async () => {
    const subHome = home("sub-broken-stdout");
    const script = `
      import { createInterface } from "node:readline";
      import { runDaemonProcess } from "./src/daemon/entry.ts";
      await runDaemonProcess({ userHome: ${JSON.stringify(userHome)} });
      const rl = createInterface({ input: process.stdin });
      rl.on("line", (line) => {
        if (line !== "burst-stdout") return;
        let step = 0;
        const next = () => {
          console.log("stdout-after-close-" + step);
          if (++step < 4) setTimeout(next, 25);
          else console.error("burst-stdout-done");
        };
        next();
      });
    `;
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
      cwd: process.cwd(),
      env: envOf("sub-broken-stdout", "0"),
      stdio: ["pipe", "pipe", "pipe"],
    });
    spawnedChildren.push(child);

    let stdout = "";
    let stderr = "";
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
      child.once("exit", (code, signal) => resolve({ code, signal })),
    );
    const ready = await new Promise<URL>((resolve, reject) => {
      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
        const match = /(http:\/\/127\.0\.0\.1:\d+)\/auth\?token=/.exec(stdout);
        if (match) resolve(new URL(match[1]!));
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      void exited.then(({ code, signal }) => reject(new Error(`daemon exited before ready (code=${code}, signal=${signal}): ${stderr}`)));
    });

    const stdoutClosed = new Promise<void>((resolve) => child.stdout.once("close", resolve));
    child.stdout.destroy();
    await stdoutClosed;

    const burstDone = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("daemon failed to finish stdout burst within 3s")), 3_000);
      const onStderr = () => {
        if (stderr.includes("burst-stdout-done")) {
          clearTimeout(timer);
          child.stderr.off("data", onStderr);
          resolve();
        }
      };
      child.stderr.on("data", onStderr);
      void exited.then(({ code, signal }) => {
        clearTimeout(timer);
        reject(new Error(`daemon exited unexpectedly after stdout broke (code=${code}, signal=${signal}): ${stderr}`));
      });
    });

    child.stdin.write("burst-stdout\n");
    await burstDone;

    const health = await fetch(`${ready.origin}/api/auth/status`, { signal: AbortSignal.timeout(3_000) });
    expect(health.status).toBe(200);
    const logPath = join(subHome, "state", "logs", "daemon.log");
    expect(existsSync(logPath) ? readFileSync(logPath, "utf8") : "").not.toContain("EPIPE");

    child.stdin.end();
    child.kill("SIGTERM");
    const stopResult = await Promise.race([
      exited,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("daemon ignored SIGTERM after stdout broke")), 5_000)),
    ]);
    expect(stopResult).toEqual({ code: 0, signal: null });
  }, 20_000);

  it.skipIf(process.platform === "win32")("bounds daemon.log and exits 1 promptly when a fatal flood occurs with a broken stderr pipe", async () => {
    const subHome = home("sub-fatal-flood");
    const script = `
      import { createInterface } from "node:readline";
      import { runDaemonProcess } from "./src/daemon/entry.ts";
      await runDaemonProcess({ userHome: ${JSON.stringify(userHome)} });
      console.error("stderr-ready");
      const rl = createInterface({ input: process.stdin });
      rl.on("line", (line) => {
        if (line !== "fatal-flood") return;
        for (let i = 0; i < 40; i++) {
          setImmediate(() => {
            throw new Error(i === 0 ? "root-cause-fatal" : "flood-fatal-" + i);
          });
        }
      });
    `;
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
      cwd: process.cwd(),
      env: envOf("sub-fatal-flood", "0"),
      stdio: ["pipe", "pipe", "pipe"],
    });
    spawnedChildren.push(child);

    let stdout = "";
    let stderr = "";
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
      child.once("exit", (code, signal) => resolve({ code, signal })),
    );
    await new Promise<void>((resolve, reject) => {
      let sawUrl = false;
      let sawStderr = false;
      const check = () => {
        if (sawUrl && sawStderr) resolve();
      };
      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
        if (/\/auth\?token=/.test(stdout)) {
          sawUrl = true;
          check();
        }
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
        if (stderr.includes("stderr-ready")) {
          sawStderr = true;
          check();
        }
      });
      void exited.then(({ code, signal }) => reject(new Error(`daemon exited before ready (code=${code}, signal=${signal}): ${stderr}`)));
    });

    const stderrClosed = new Promise<void>((resolve) => child.stderr.once("close", resolve));
    child.stderr.destroy();
    await stderrClosed;

    child.stdin.write("fatal-flood\n");
    const stopResult = await Promise.race([
      exited,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("daemon hung during fatal flood with broken stderr")), 5_000)),
    ]);
    expect(stopResult).toEqual({ code: 1, signal: null });

    const logPath = join(subHome, "state", "logs", "daemon.log");
    const log = readFileSync(logPath, "utf8");
    expect(log).toContain("root-cause-fatal");
    expect(log).not.toContain("EPIPE");
    expect(log.match(/未捕获异常 \(uncaughtException\)/g)?.length ?? 0).toBeLessThanOrEqual(10);
    expect(log).toContain("后续不再写入日志");
    expect(existsSync(`${logPath}.1`)).toBe(false);
  }, 20_000);

  it.skipIf(process.platform === "win32")("exits cleanly on single or repeated SIGTERM even when console.error throws EPIPE", async () => {
    const runCase = async (name: string, repeated: boolean) => {
      const script = `
        import { runDaemonProcess } from "./src/daemon/entry.ts";
        await runDaemonProcess({ userHome: ${JSON.stringify(userHome)} });
        console.error = () => {
          throw Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
        };
        if (${JSON.stringify(repeated)}) {
          process.emit("SIGTERM", "SIGTERM");
          process.emit("SIGTERM", "SIGTERM");
        } else {
          console.log("armed-for-sigterm");
        }
      `;
      const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
        cwd: process.cwd(),
        env: envOf(name, "0"),
        stdio: ["ignore", "pipe", "pipe"],
      });
      spawnedChildren.push(child);

      let stdout = "";
      const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
        child.once("exit", (code, signal) => resolve({ code, signal })),
      );
      if (!repeated) {
        await new Promise<void>((resolve, reject) => {
          child.stdout.on("data", (chunk: Buffer) => {
            stdout += chunk.toString("utf8");
            if (stdout.includes("armed-for-sigterm")) resolve();
          });
          void exited.then(({ code, signal }) => reject(new Error(`daemon exited before armed (code=${code}, signal=${signal})`)));
        });
        child.kill("SIGTERM");
      }
      return await Promise.race([
        exited,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("daemon hung on SIGTERM when console.error threw EPIPE")), 5_000)),
      ]);
    };

    expect(await runCase("sub-signal-epipe-once", false)).toEqual({ code: 0, signal: null });
    expect(await runCase("sub-signal-epipe-twice", true)).toEqual({ code: 1, signal: null });
  }, 20_000);

  it("absorbs cross-platform broken stdio stream errors without crashing or leaking error listeners", async () => {
    const script = `
      import { runDaemonProcess } from "./src/daemon/entry.ts";
      await runDaemonProcess({ userHome: ${JSON.stringify(userHome)} });
      for (const code of ["EPIPE", "ECONNRESET", "EOF", "EBADF", "EIO", "ENXIO", "ERR_STREAM_DESTROYED", "ERR_STREAM_WRITE_AFTER_END", "ENOSPC"]) {
        process.stderr.emit("error", Object.assign(new Error("stderr " + code), { code }));
        process.stdout.emit("error", Object.assign(new Error("stdout " + code), { code }));
      }
      process.stdout.write("stdio-errors-survived:" + process.stderr.listenerCount("error") + "," + process.stdout.listenerCount("error") + "\\n", () => process.exit(0));
    `;
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
      cwd: process.cwd(),
      env: envOf("sub-stdio-codes", "0"),
      stdio: ["ignore", "pipe", "pipe"],
    });
    spawnedChildren.push(child);

    let stdout = "";
    let stderr = "";
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
      child.once("exit", (code, signal) => resolve({ code, signal })),
    );
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
    const result = await Promise.race([
      exited,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`daemon hung on stdio stream errors: ${stderr}`)), 10_000)),
    ]);

    expect(result).toEqual({ code: 0, signal: null });
    expect(/stdio-errors-survived:(\d+),(\d+)/.exec(stdout)?.slice(1).map(Number)).toEqual([1, 1]);
  }, 20_000);

  it("clears observedQuota and persisted session rateLimit and retires idle process on in-app and external credential change", async () => {
    const scratch = join(dir, "cred-sync");
    const projectDir = join(scratch, "project");
    const claudeDir = join(userHome, ".claude");
    mkdirSync(projectDir, { recursive: true });
    mkdirSync(claudeDir, { recursive: true });
    const credFile = join(claudeDir, ".credentials.json");
    writeFileSync(credFile, JSON.stringify({ claudeAiOauth: { expiresAt: 1000 } }), "utf8");

    const scriptFile = join(scratch, "fake-claude-script.json");
    const logFile = join(scratch, "fake-claude.log");
    const futureReset = Math.floor(Date.now() / 1000) + 3600;
    const writeFakeScript = (mode: "quota_fail" | "healthy") => {
      writeFileSync(
        scriptFile,
        JSON.stringify({
          defaultTurn:
            mode === "quota_fail"
              ? {
                  rateLimit: {
                    status: "rejected",
                    resetsAt: futureReset,
                    unifiedWindows: { five_hour: { utilization: 1, resetsAt: futureReset, status: "rejected" } },
                  },
                  result: { subtype: "error_during_execution", isError: true, result: "HTTP 429 rate_limit_error" },
                }
              : { rateLimit: false, steps: [{ text: "ok" }] },
        }),
        "utf8",
      );
    };
    writeFakeScript("healthy");

    const env = envOf("cred-sync-hub", "0");
    env.HOME = userHome;
    env.USERPROFILE = userHome;
    env.AGENT_HUB_CLAUDE = wrapScriptAsPlatformCli(FAKE_CLAUDE, scratch, "fake-claude");
    vi.stubEnv("FAKE_CLAUDE_SCRIPT", scriptFile);
    vi.stubEnv("FAKE_CLAUDE_LOG", logFile);
    vi.stubEnv("FAKE_CLAUDE_STATE", scratch);

    const daemon = await startDaemon({ userHome, env, log: () => {} });
    running.push(daemon);

    const origin = new URL(daemon.url).origin;
    const login = await fetch(daemon.url, { redirect: "manual" });
    const cookie = login.headers.get("set-cookie")?.split(";", 1)[0] ?? "";
    const headers = { "content-type": "application/json", origin, cookie };

    const createPm = async (name: string) => {
      const res = await fetch(`${origin}${API_PATHS.pms}`, {
        method: "POST",
        headers,
        body: JSON.stringify({ name, persona: "Test PM", vendor: "claude", folder: projectDir }),
      });
      expect(res.status).toBe(201);
      return (await res.json()) as { pmId: number; conversationId: number };
    };
    const healthyPm = await createPm("HealthyPM");
    const limitedPm = await createPm("LimitedPM");

    const getState = async () => {
      const stateRes = await fetch(`${origin}${API_PATHS.state}`, { headers: { cookie } });
      return (await stateRes.json()) as {
        sessions: Array<{ pmId: number | null; status: string; rateLimit: { status: string } | null }>;
        conversations: Array<{ conversation: { id: number }; messages: Array<{ id: number; status: string }> }>;
      };
    };
    const getPmSession = async (pmId: number) => (await getState()).sessions.find((s) => s.pmId === pmId) ?? null;
    const sendMsg = async (convId: number, clientId: string, text: string) => {
      const res = await fetch(`${origin}${API_PATHS.messages(convId)}`, {
        method: "POST",
        headers,
        body: JSON.stringify({ clientId, text }),
      });
      expect(res.status).toBe(200);
      return ((await res.json()) as { messageId: number }).messageId;
    };
    const waitStatus = async (convId: number, msgId: number, expected: string) => {
      await vi.waitFor(
        async () => {
          const state = await getState();
          const conv = state.conversations.find((c) => c.conversation.id === convId);
          expect(conv?.messages.find((m) => m.id === msgId)?.status).toBe(expected);
        },
        { timeout: 10_000, interval: 50 },
      );
    };
    const pidForText = (needle: string) =>
      readJsonLog<{ kind: string; pid: number; line?: string }>(logFile).find((e) => e.kind === "stdin" && e.line?.includes(needle))?.pid;

    // HealthyPM starts warm on account A.
    const healthyMsg1 = await sendMsg(healthyPm.conversationId, "h-1", "warm turn");
    await waitStatus(healthyPm.conversationId, healthyMsg1, "replied");
    expect((await getPmSession(healthyPm.pmId))?.status).toBe("running");
    const pid1 = pidForText("warm turn");
    expect(pid1).toBeTypeOf("number");

    // LimitedPM hits quota failure -> persists rateLimit rejection.
    writeFakeScript("quota_fail");
    const limitedMsg1 = await sendMsg(limitedPm.conversationId, "l-1", "quota turn");
    await waitStatus(limitedPm.conversationId, limitedMsg1, "failed");
    expect((await getPmSession(limitedPm.pmId))?.rateLimit?.status).toBe("rejected");

    // In-app API key save clears persisted rateLimit rejection and retires HealthyPM's idle PID.
    writeFakeScript("healthy");
    const keyRes = await fetch(`${origin}${API_PATHS.providerAuthApiKey("claude")}`, {
      method: "POST",
      headers,
      body: JSON.stringify({ apiKey: "sk-ant-api03-test-switch-key" }),
    });
    expect(keyRes.status).toBe(200);

    await vi.waitFor(
      async () => {
        expect((await getPmSession(healthyPm.pmId))?.status).toBe("idle");
        expect((await getPmSession(limitedPm.pmId))?.rateLimit?.status).not.toBe("rejected");
      },
      { timeout: 5_000, interval: 50 },
    );

    // HealthyPM Turn 2 spawns a fresh PID and stays warm; LimitedPM triggers rejected rateLimit again.
    const healthyMsg2 = await sendMsg(healthyPm.conversationId, "h-2", "after in-app switch");
    await waitStatus(healthyPm.conversationId, healthyMsg2, "replied");
    const pid2 = pidForText("after in-app switch");
    expect(pid2).toBeTypeOf("number");
    expect(pid2).not.toBe(pid1);

    writeFakeScript("quota_fail");
    const limitedMsg2 = await sendMsg(limitedPm.conversationId, "l-2", "quota turn 2");
    await waitStatus(limitedPm.conversationId, limitedMsg2, "failed");
    expect((await getPmSession(limitedPm.pmId))?.rateLimit?.status).toBe("rejected");

    // External healthy switch modifies .credentials.json -> past the short coalescing cache TTL, HealthyPM Turn 3
    // detects credentialRevision change on deliverNext, replaces PID without RELAUNCH_NOTE, and clears LimitedPM's rateLimit.
    writeFakeScript("healthy");
    writeFileSync(credFile, JSON.stringify({ claudeAiOauth: { expiresAt: 2000, account: "b" } }), "utf8");
    await new Promise((r) => setTimeout(r, CREDENTIAL_REVISION_CACHE_TTL_MS + 100));
    const healthyMsg3 = await sendMsg(healthyPm.conversationId, "h-3", "after external switch");
    await waitStatus(healthyPm.conversationId, healthyMsg3, "replied");

    const pid3 = pidForText("after external switch");
    expect(pid3).toBeTypeOf("number");
    expect(pid3).not.toBe(pid2);
    await vi.waitFor(
      async () => {
        expect((await getPmSession(limitedPm.pmId))?.rateLimit?.status).not.toBe("rejected");
      },
      { timeout: 5_000, interval: 50 },
    );
    const logLines = readFileSync(logFile, "utf8");
    expect(logLines).not.toContain(RELAUNCH_NOTE);
  }, 30_000);

  it("drains in-flight credential refresh on daemon.stop() without touching closed SQLite", async () => {
    const claudeDir = join(userHome, ".claude");
    mkdirSync(claudeDir, { recursive: true });
    const credFile = join(claudeDir, ".credentials.json");
    writeFileSync(credFile, JSON.stringify({ claudeAiOauth: { expiresAt: 1000 } }), "utf8");

    const env = envOf("cred-shutdown-hub", "0");
    env.HOME = userHome;
    env.USERPROFILE = userHome;
    const logFile = join(dir, "fake-claude-shut.log");
    env.FAKE_CLAUDE_LOG = logFile;
    env.AGENT_HUB_CLAUDE = wrapScriptAsPlatformCli(FAKE_CLAUDE, dir, "fake-claude-shut");
    const daemonLogs: string[] = [];
    const daemon = await startDaemon({ userHome, env, log: (line) => daemonLogs.push(line) });
    running.push(daemon);

    const origin = new URL(daemon.url).origin;
    const login = await fetch(daemon.url, { redirect: "manual" });
    const cookie = login.headers.get("set-cookie")?.split(";", 1)[0] ?? "";
    await login.body?.cancel();

    // Mutate credentials and wait until /api/providers?refresh=1 is actually in flight on the server before stopping.
    writeFileSync(credFile, JSON.stringify({ claudeAiOauth: { expiresAt: 2000, swapped: true } }), "utf8");
    const pendingQuota = fetch(`${origin}${API_PATHS.quota}?refresh=1`, { headers: { cookie } }).catch(() => null);
    const pendingProviders = fetch(`${origin}${API_PATHS.providers}?refresh=1`, { headers: { cookie } }).catch(() => null);
    await vi.waitFor(
      () => {
        const versionProbes = existsSync(logFile)
          ? readJsonLog<{ kind: string; argv?: string[] }>(logFile).filter((e) => e.kind === "argv" && e.argv?.includes("--version"))
          : [];
        expect(versionProbes.length).toBeGreaterThan(0);
      },
      { timeout: 5_000, interval: 10 },
    );

    await daemon.stop();
    await Promise.allSettled([pendingQuota, pendingProviders]);
    expect(daemonLogs.join("\n")).not.toMatch(/database is not open|ERR_SQLITE|关闭.*出错/i);
  }, 20_000);
});
