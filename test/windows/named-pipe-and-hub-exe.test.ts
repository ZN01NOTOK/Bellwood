import { execFileSync, spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FakeHubLedger } from "../../src/daemon/agent-api/fake-ledger.ts";
import { createAgentApi, startAgentApi, type RunningAgentApi } from "../../src/daemon/agent-api/server.ts";
import { installHubShim } from "../../src/daemon/agent-api/shim.ts";
import { createSessionTokens } from "../../src/daemon/agent-api/tokens.ts";
import { startDaemon, type RunningDaemon } from "../../src/daemon/daemon.ts";
import { removeTreeWithRetry, requireWinHelperBinary } from "../../src/daemon/platform/index.ts";
import { DaemonAlreadyRunningError } from "../../src/daemon/store/index.ts";
import { ENV_HOME, ENV_HUB_SOCK, ENV_HUB_TOKEN, ENV_PORT, VENDOR_LIST } from "../../src/shared/index.ts";
import { isWindowsNamedPipe, resolveHubPaths } from "../../src/shared/paths.ts";
import { SEARCH_FLAGS } from "../../src/shared/search-input.ts";
import { writeDiagLog } from "./diag-helper.ts";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    try {
      await fn();
    } catch (err) {
      writeDiagLog("pipe-cleanup", String(err));
    }
  }
});

function findGitBash(): string {
  const candidates = [
    join(process.env.ProgramFiles ?? "C:\\Program Files", "Git", "bin", "bash.exe"),
    join(process.env.ProgramFiles ?? "C:\\Program Files", "Git", "usr", "bin", "bash.exe"),
  ];
  const hit = candidates.find((c) => existsSync(c));
  if (!hit) throw new Error("Git Bash not found on Windows runner");
  return hit;
}

function runChildAsync(
  command: string,
  args: readonly string[],
  options: { env?: NodeJS.ProcessEnv; input?: string; windowsVerbatimArguments?: boolean },
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...args], {
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      ...(options.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({ status: code, stdout, stderr });
    });
    if (options.input !== undefined) {
      child.stdin.end(options.input, "utf8");
    } else {
      child.stdin.end();
    }
  });
}

describe.runIf(process.platform === "win32")("Windows 真机集成：命名管道、hub.exe 三种 Shell 防注入与单实例互斥", () => {
  it.each(["pipe", "tcp"])("hub.exe search over %s never retries a lost reply or wrapper 404", { timeout: 30_000 }, async (transport) => {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "fusa-search-")));
    cleanups.push(() => removeTreeWithRetry(dir));
    const { hubSock, hubBinDir: binDir } = resolveHubPaths({}, dir);
    let endpoint = hubSock;
    const ledger = new FakeHubLedger();
    const tokens = createSessionTokens();
    const app = createAgentApi({ ledger, tokens, boundSocketPath: () => endpoint });
    cleanups.push(() => app.close());
    const requests: string[] = [];
    let mode: "ok" | "drop" | "legacy" = "ok";
    app.server.prependListener("request", (req) => requests.push(`${req.method} ${req.url}`));
    app.addHook("preHandler", async (req, reply) => {
      if (req.url !== "/hub/cli") return;
      if (mode === "legacy") return reply.code(404).send({});
      // Drop only the outer response after the inner search has completed.
      if (mode === "drop") reply.raw.end = () => reply.raw.destroy();
    });
    if (transport === "pipe") {
      expect(isWindowsNamedPipe(endpoint)).toBe(true);
      await app.listen({ path: endpoint });
    } else {
      endpoint = (await app.listen({ host: "127.0.0.1", port: 0 })).replace("http:", "tcp:");
    }

    const token = tokens.issue(77);
    const env = { ...process.env, [ENV_HUB_TOKEN]: token, [ENV_HUB_SOCK]: endpoint };
    const hub = installHubShim({ binDir });
    const run = async (args: string[], routes: string[], calls: number) => {
      const result = await runChildAsync(hub, args, { env });
      expect.soft(requests.splice(0)).toEqual(routes);
      expect.soft(ledger.calls.splice(0).map(call => call.command)).toEqual(Array(calls).fill("search"));
      expect(result.stderr.includes(token)).toBe(false);
      return result;
    };
    const search = ["search", "term"];
    const direct = ["POST /hub/cli", "POST /v1/search"];
    const config = join(binDir, "hub.json");
    const { node, main } = JSON.parse(readFileSync(config, "utf8"));
    writeFileSync(config, JSON.stringify({ node, main }));
    expect((await run(search, ["POST /v1/search"], 1)).status).toBe(0);
    installHubShim({ binDir });
    const ask = await runChildAsync(hub, ["--stdin", "graph", "--stdin", "ask", "search", "--question", "Q"], { env, input: "details\n" });
    expect(ask.status).toBe(0);
    expect(requests.splice(0)).toEqual(["POST /hub/cli", "POST /v1/ask"]);
    expect(ledger.calls.splice(0)).toEqual([{ sessionId: 77, command: "ask", args: { node: "search", text: "Q\n\ndetails" } }]);
    expect((await run(["search", "--", "--help"], direct, 1)).status).toBe(0);
    expect((await run(["--scope", "user", "--limit=2", "search", "--", "--stdin"], direct, 1)).status).toBe(0);
    for (const args of [["help", "search"], ["search", "--help"], ["search", "term", "-h"]]) {
      const help = await run(args, [], 0);
      expect(help.status).toBe(0);
      expect(help.stdout).toContain("hub search");
    }
    mode = "drop";
    const lost = await run(search, direct, 1);
    expect.soft(lost.status).toBe(3);
    expect.soft(lost.stderr).toContain("可能已经执行");
    mode = "legacy";
    const prefixes = [["--scope", "user", "--after", "1", "--limit", "2"], ["--at", "1", "--around", "0"], ["--cursor", "search"]];
    expect(prefixes.flat().filter(arg => arg.startsWith("--")).sort()).toEqual(SEARCH_FLAGS.map(flag => `--${flag}`).sort());
    for (const args of [search, ...prefixes.map(prefix => [...prefix, "search"])]) {
      const unsupported = await run(args, ["POST /hub/cli"], 0);
      expect.soft(unsupported.status).toBe(3);
      expect.soft(unsupported.stderr).toContain("升级或重启");
    }
  });

  it("cmd / pwsh / Git Bash 调用 hub.exe 传递特殊元字符、中文、emoji 与多行 stdin 逐字节无损；Git Bash 下 /model 参数报可读中文错", { timeout: 30_000 }, async () => {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "fusa-pipe-hub-")));
    cleanups.push(() => removeTreeWithRetry(dir));

    const paths = resolveHubPaths({}, dir);
    expect(isWindowsNamedPipe(paths.hubSock)).toBe(true);

    const ledger = new FakeHubLedger();
    const tokens = createSessionTokens();
    const api: RunningAgentApi = await startAgentApi({
      ledger,
      tokens,
      runDir: paths.runDir,
      hubSock: paths.hubSock,
    });
    cleanups.push(() => api.close());

    const hubExe = installHubShim({ binDir: paths.hubBinDir });
    expect(hubExe.endsWith("hub.exe")).toBe(true);
    const token = tokens.issue(77);
    const baseEnv = {
      ...process.env,
      PATH: `${paths.hubBinDir};${process.env.PATH ?? process.env.Path ?? ""}`,
      [ENV_HUB_TOKEN]: token,
      [ENV_HUB_SOCK]: api.socketPath,
    };

    const trickyKeywords = [
      "a&b",
      "a|b",
      "%PATH%",
      "!x!",
      "^caret^",
      '"quoted"',
      "中文关键字",
      "🚀emoji",
    ];

    // 1) cmd.exe /d /c（用外层双引号与转义双引号，验证 hub.exe 绕过 .cmd 二次解析，%PATH% 不展开为系统路径当用延时/变量保护或 pwsh/bash 原样传）
    ledger.calls.length = 0;
    const cmdRes = await runChildAsync(
      "cmd.exe",
      ["/d", "/s", "/c", '"hub search "a&b" "a|b" "^caret^" "中文关键字" "🚀emoji""'],
      { env: baseEnv, windowsVerbatimArguments: true },
    );
    expect(cmdRes.status, cmdRes.stderr).toBe(0);
    expect((ledger.calls.at(-1)?.args as { keywords: string[] }).keywords).toEqual([
      "a&b",
      "a|b",
      "^caret^",
      "中文关键字",
      "🚀emoji",
    ]);

    // 2) PowerShell 7 (pwsh) 传递全集特殊参数（含字面 %PATH%、!x!、引号）
    ledger.calls.length = 0;
    const pwshLit = trickyKeywords.map((s) => `'${s.replaceAll("'", "''")}'`).join(" ");
    const pwshRes = await runChildAsync(
      "pwsh.exe",
      ["-NoProfile", "-Command", `& hub search ${pwshLit}`],
      { env: baseEnv },
    );
    expect(pwshRes.status, pwshRes.stderr).toBe(0);
    expect((ledger.calls.at(-1)?.args as { keywords: string[] }).keywords).toEqual(trickyKeywords);

    // 3) Git Bash (bash.exe -c) 传递全集特殊参数 + 多行 --stdin
    const gitBash = findGitBash();
    ledger.calls.length = 0;
    const bashLit = trickyKeywords.map((s) => `'${s}'`).join(" ");
    const bashRes = await runChildAsync(
      gitBash,
      ["-c", `hub search ${bashLit}`],
      { env: baseEnv },
    );
    expect(bashRes.status, bashRes.stderr).toBe(0);
    expect((ledger.calls.at(-1)?.args as { keywords: string[] }).keywords).toEqual(trickyKeywords);

    // 多行 --stdin（含换行、%PATH%、&、|、中文、emoji）逐字节一致
    ledger.calls.length = 0;
    const multilinePayload = "第一行 & | ^ %PATH% !x!\n第二行 \"引号\" 中文 🚀\n第三行末尾";
    const stdinRes = await runChildAsync(hubExe, ["memory", "set", "--stdin"], {
      env: baseEnv,
      input: `${multilinePayload}\n`,
    });
    expect(stdinRes.status, stdinRes.stderr).toBe(0);
    expect((ledger.calls.at(-1)?.args as { text: string }).text).toBe(multilinePayload);

    // 4) Git Bash 下不带 MSYS_NO_PATHCONV 传 `/model` 开头的参数：MSYS 改写后应报可读中文错（退出码 2）
    const msysSlashRes = await runChildAsync(
      gitBash,
      ["-c", "hub search /model"],
      { env: baseEnv },
    );
    expect(msysSlashRes.status).toBe(2);
    expect(msysSlashRes.stderr).toContain("Git Bash (MSYSTEM)");
  });

  it("同一数据目录启动第二个后台立即被目录锁 / admin 管道拒绝（DaemonAlreadyRunningError）", { timeout: 30_000 }, async () => {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "fusa-single-inst-")));
    cleanups.push(() => removeTreeWithRetry(dir));
    const userHome = join(dir, "user");
    const dataHome = join(dir, "data");
    mkdirSync(userHome, { recursive: true });

    const env = {
      ...process.env,
      [ENV_HOME]: dataHome,
      [ENV_PORT]: "0",
      ...Object.fromEntries(VENDOR_LIST.map(({ id, cli }) => [cli.envVar, join(dir, `missing-${id}`)])),
    };

    const first: RunningDaemon = await startDaemon({
      userHome,
      env,
      log: () => {},
    });
    cleanups.push(() => first.stop());

    await expect(
      startDaemon({
        userHome,
        env,
          log: () => {},
      }),
    ).rejects.toThrow(DaemonAlreadyRunningError);

    // 同时核验 fusa-run inspect 对当前存活进程给出稳定创建时间
    const helperOut = execFileSync(
      join(process.env.AGENT_HUB_WIN_HELPERS || join(process.cwd(), "apps", "windows", "target", "release"), "fusa-run.exe"),
      ["inspect", "--pid", String(process.pid)],
      { encoding: "utf8", windowsHide: true },
    );
    const inspected = JSON.parse(helperOut) as { alive: boolean; creationTime?: string };
    expect(inspected.alive).toBe(true);
    expect(inspected.creationTime).toMatch(/^\d+$/);
  });

  it("裸 hub.exe 与损坏 hub.json 失败退出时输出结构化诊断（含 exe、错误类别与 Win32 OS 错误码），绝不泄漏 HUB_TOKEN 明文", { timeout: 30_000 }, async () => {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "fusa-hub-diag-")));
    cleanups.push(() => removeTreeWithRetry(dir));

    const bareHubExe = join(dir, "hub.exe");
    copyFileSync(requireWinHelperBinary("hub.exe"), bareHubExe);
    const missingPipe = `\\\\.\\pipe\\fusa-missing-diag-${process.pid}`;
    const canaryToken = "canary_secret_win_token_no_leak_42";

    const missingCfg = await runChildAsync(bareHubExe, ["status"], {
      env: {
        ...process.env,
        [ENV_HUB_SOCK]: missingPipe,
        [ENV_HUB_TOKEN]: canaryToken,
      },
    });
    expect(missingCfg.status).toBe(3);
    const exeLine = missingCfg.stderr
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .find((line) => line.startsWith("exe: "));
    expect(exeLine, missingCfg.stderr).toBeDefined();
    expect(realpathSync.native(exeLine!.slice("exe: ".length)).toLowerCase()).toBe(bareHubExe.toLowerCase());
    expect(missingCfg.stderr).toContain("NotFound");
    expect(missingCfg.stderr).toContain("HUB_SOCK=present");
    expect(missingCfg.stderr).toContain("HUB_TOKEN=present");
    expect(missingCfg.stderr).toContain("stage=connect_named_pipe");
    expect(missingCfg.stderr).toContain("os_error=2");
    expect(missingCfg.stderr).not.toContain(canaryToken);

    writeFileSync(join(dir, "hub.json"), "{broken-json", "utf8");
    const envWithoutHub = { ...process.env };
    delete envWithoutHub[ENV_HUB_SOCK];
    delete envWithoutHub[ENV_HUB_TOKEN];
    const brokenCfg = await runChildAsync(bareHubExe, ["status"], { env: envWithoutHub });
    expect(brokenCfg.status).toBe(3);
    expect(brokenCfg.stderr).toContain("ParseError");
    expect(brokenCfg.stderr).toContain("HUB_SOCK=missing");
    expect(brokenCfg.stderr).toContain("HUB_TOKEN=missing");
    expect(brokenCfg.stderr).toContain("stage=env_check");

    const invalidToken = "canary_bad token_99";
    const badTokRes = await runChildAsync(bareHubExe, ["status"], {
      env: {
        ...process.env,
        [ENV_HUB_SOCK]: missingPipe,
        [ENV_HUB_TOKEN]: invalidToken,
      },
    });
    expect(badTokRes.status).toBe(3);
    expect(badTokRes.stderr).toContain("HUB_TOKEN=present");
    expect(badTokRes.stderr).toContain("hub_token_invalid_chars");
    expect(badTokRes.stderr).not.toContain("canary_bad");

    const env = { ...process.env, [ENV_HUB_SOCK]: missingPipe, [ENV_HUB_TOKEN]: canaryToken };
    const args = ["search", "term"];
    const fallback = await runChildAsync(installHubShim({ binDir: dir }), args, { env });
    expect(fallback.status).toBe(3);
    expect(fallback.stderr).toContain("连不上守护进程");
    const blocked = installHubShim({ binDir: dir, nodePath: join(dir, "missing-node.exe") });
    const denied = await runChildAsync(blocked, args, { env });
    expect(denied.status).toBe(4);
    expect(denied.stderr).toContain("启动");
    expect(denied.stderr).toContain("stage=connect_named_pipe");
    expect(denied.stderr).not.toContain(canaryToken);
  });
});
