import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { prepareOsSandboxForLaunch, spawnInWriteScope } from "../../src/daemon/driver/write-scope.ts";
import { mergePathPrependedEnv } from "../../src/daemon/platform/index.ts";
import { LOCAL_ERRORS } from "../../src/shared/errors.ts";
import {
  ENV_DB_SHARED_ACCESS,
  ENV_HUB_SOCK,
  ENV_HUB_TOKEN,
  ENV_MESH_PORT,
  ENV_RELAY_URL,
  HUB_EXIT,
  VENDOR_LIST,
  workerWriteScope,
} from "../../src/shared/index.ts";
import { resolveHubPaths } from "../../src/shared/paths.ts";
import { readJsonLog } from "../append-log.ts";
import { Client, isAlive, waitUntil } from "../e2e/harness.ts";
import type { FakeLogEntry } from "../fake-claude/fake-claude.ts";
import { wrapScriptAsPlatformCli } from "../fake-cli-shim.ts";
import { buildIsolatedEnv, createIsolatedHome } from "../mock-llm/isolation.ts";
import { MOCK_LLM_PROXY_BLACKHOLE_URL } from "../mock-llm/limits.ts";
import { expectHubToolSucceeded, readHubCallRows } from "../mock-llm/server.ts";
import {
  findSupervisorRunnerBinary,
  findWinHelpersDir,
  sendWindowsShutdown,
  spawnSupervisedDaemon,
  writeRuntimeManifestFile,
} from "../mock-llm/harness.ts";
import { writeDiagLog } from "./diag-helper.ts";

const FAKE_CLAUDE = fileURLToPath(new URL("../fake-claude/fake-claude.ts", import.meta.url));
const cleanups: Array<() => Promise<void> | void> = [];

function normalizeWinPathEntry(raw: string): string {
  const trimmed = raw.trim().replace(/^"+|"+$/gu, "");
  let resolved = trimmed;
  try {
    if (trimmed !== "" && existsSync(trimmed)) {
      resolved = realpathSync.native(trimmed);
    }
  } catch {
    resolved = trimmed;
  }
  const stripped = resolved.startsWith("\\\\?\\") && !resolved.slice(4, 8).toLowerCase().startsWith("unc\\")
    ? resolved.slice(4)
    : resolved;
  return stripped.replace(/\//gu, "\\").replace(/\\+$/u, "").toLowerCase();
}

function overlayEnvCaseInsensitive(
  base: Record<string, string>,
  overrides: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = { ...base };
  for (const [key, value] of Object.entries(overrides)) {
    const lower = key.toLowerCase();
    for (const existing of Object.keys(out)) {
      if (existing.toLowerCase() === lower && existing !== key) {
        delete out[existing];
      }
    }
    out[key] = value;
  }
  return out;
}

function runChildAsync(
  command: string,
  args: readonly string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; input?: string },
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...args], {
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ status: code, stdout, stderr }));
    if (options.input !== undefined) child.stdin.end(options.input, "utf8");
    else child.stdin.end();
  });
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    try {
      await fn();
    } catch (err) {
      writeDiagLog("supervisor-e2e-cleanup", String(err));
    }
  }
});

describe.runIf(process.platform === "win32")("Windows fusa-supervisor end-to-end smoke and negative controls", () => {
  it(
    "boots real Bellwood daemon via supervisor-runner with manifest integrity, clean PATH, hub.exe in normal & restricted-token Worker, NC-1, NC-4, and NC-5",
    { timeout: 90_000 },
    async () => {
      const runnerPath = findSupervisorRunnerBinary();
      expect(runnerPath, "supervisor-runner.exe must be compiled before running test/windows").not.toBeNull();
      const winHelpersDir = findWinHelpersDir();
      expect(winHelpersDir, "winHelpersDir with fusa-run.exe and hub.exe must exist").not.toBeNull();

      const isolated = createIsolatedHome({ prefix: "fusa-sup-e2e-" });
      let cleaned = false;
      cleanups.push(async () => {
        if (!cleaned) {
          cleaned = true;
          await isolated.cleanup();
        }
      });

      const root = isolated.rootDir;
      const homeDir = isolated.homeDir;
      const appDataDir = join(root, "app");
      const hubHomeDir = isolated.dataDir;
      const workDir = isolated.workDir;
      const fakeDir = join(root, "fake");
      for (const dir of [appDataDir, fakeDir]) {
        mkdirSync(dir, { recursive: true });
      }

      const logFile = join(fakeDir, "fake-claude.log");
      const scriptFile = join(fakeDir, "script.json");
      writeFileSync(scriptFile, JSON.stringify({ turns: [{ reply: "supervisor-pm-ready" }] }), "utf8");
      const fakeClaudeBin = wrapScriptAsPlatformCli(FAKE_CLAUDE, fakeDir, "fake-claude");

      const pinnedVendors = Object.fromEntries(
        VENDOR_LIST.map(({ id, cli }) => [cli.envVar, id === "claude" ? fakeClaudeBin : join(fakeDir, `no-${id}`)]),
      );

      const isolatedEnv = buildIsolatedEnv({
        homeDir,
        vendorEnv: {
          [ENV_MESH_PORT]: "0",
          [ENV_RELAY_URL]: MOCK_LLM_PROXY_BLACKHOLE_URL,
          [ENV_DB_SHARED_ACCESS]: "1",
          FAKE_CLAUDE_LOG: logFile,
          FAKE_CLAUDE_SCRIPT: scriptFile,
          FAKE_CLAUDE_STATE: fakeDir,
          ...pinnedVendors,
        },
      });

      const supervised = await spawnSupervisedDaemon({
        appDataDir,
        hubHomeDir,
        env: isolatedEnv,
        supervisor: { mode: "supervisor", runnerPath: runnerPath!, winHelpersDir: winHelpersDir! },
      });
      let stopped = false;
      cleanups.push(async () => {
        if (!stopped) {
          stopped = true;
          await supervised.daemon.terminate();
        }
      });

      expect(supervised.ready.port).toBeGreaterThan(0);
      expect(supervised.ready.pid).toBeGreaterThan(0);
      expect(existsSync(supervised.ready.logPath)).toBe(true);

      const paths = resolveHubPaths({ AGENT_HUB_HOME: hubHomeDir }, homeDir, { platform: "win32" });
      const hubExe = join(paths.hubBinDir, "hub.exe");
      const hubJsonPath = join(paths.hubBinDir, "hub.json");
      expect(existsSync(hubExe)).toBe(true);
      expect(existsSync(hubJsonPath)).toBe(true);
      const hubJson = JSON.parse(readFileSync(hubJsonPath, "utf8")) as { direct_pipe?: boolean; node?: string };
      expect(hubJson.direct_pipe).toBe(true);

      const client = await Client.login(supervised.daemon);
      const pm = await client.createPm({
        name: "sup-pm",
        vendor: "claude",
        persona: "WIN_SUP_MEMORY_SENTINEL",
        folder: workDir,
      });
      await client.post(pm.conversationId, "boot pm once");
      const envEntry = await waitUntil("fake claude PM session env recorded", () => {
        const entries = readJsonLog<FakeLogEntry>(logFile);
        return entries.find(
          (e): e is Extract<FakeLogEntry, { kind: "env" }> =>
            e.kind === "env" &&
            typeof e.env[ENV_HUB_TOKEN] === "string" &&
            e.env[ENV_HUB_TOKEN] !== "" &&
            typeof e.env[ENV_HUB_SOCK] === "string" &&
            e.env[ENV_HUB_SOCK] !== "",
        );
      });

      const pmEnv = envEntry.env;
      const pmExecEnv = overlayEnvCaseInsensitive(isolatedEnv, pmEnv);
      const pmPath = pmEnv.PATH ?? pmEnv.Path ?? "";
      const pathEntries = pmPath.split(";").filter(Boolean).map(normalizeWinPathEntry);
      const normHelpers = normalizeWinPathEntry(winHelpersDir!);
      const normHubBin = normalizeWinPathEntry(paths.hubBinDir);

      // NC-1 positive invariant: supervisor must never expose win_helpers_dir on daemon PATH.
      expect(pathEntries, `Daemon/PM PATH must not contain win_helpers_dir (${winHelpersDir}): ${pmPath}`).not.toContain(
        normHelpers,
      );
      expect(pathEntries, `Daemon/PM PATH must include hubBinDir (${paths.hubBinDir}): ${pmPath}`).toContain(normHubBin);

      const whereHub = await runChildAsync("where.exe", ["hub"], { cwd: workDir, env: pmExecEnv });
      expect(whereHub.status, whereHub.stderr).toBe(0);
      const whereFirst = whereHub.stdout.split(/\r?\n/u).find((l) => l.trim() !== "") ?? "";
      expect(normalizeWinPathEntry(whereFirst)).toBe(normalizeWinPathEntry(hubExe));

      const statusRes = await runChildAsync(hubExe, ["status"], { env: pmExecEnv });
      expect(statusRes.status, statusRes.stderr).toBe(0);
      expect(statusRes.stdout).toContain("你是项目经理“sup-pm”");
      expect(statusRes.stderr).toBe("");

      const memSetRes = await runChildAsync(hubExe, ["memory", "set", "--stdin"], {
        env: pmExecEnv,
        input: "- [rule] WIN_SUP_MEMORY_UPDATED\n",
      });
      expect(memSetRes.status, memSetRes.stderr).toBe(0);

      const memShowRes = await runChildAsync(hubExe, ["memory", "show"], { env: pmExecEnv });
      expect(memShowRes.status, memShowRes.stderr).toBe(0);
      expect(memShowRes.stdout).toContain("WIN_SUP_MEMORY_UPDATED");

      const hubCalls = readHubCallRows(join(hubHomeDir, "state", "hub.sqlite"));
      expect(hubCalls.some((r) => r.command === "status" && r.ok === 1 && r.error_code === null)).toBe(true);
      expect(hubCalls.some((r) => r.command === "memory.show" && r.ok === 1 && r.error_code === null)).toBe(true);

      // Restricted-token Worker inside real daemon's hardened run\ PROTECTED_DACL: hub.exe succeeds while state\ui-token, admin pipe, and sibling ctrl_pipe are denied.
      const stateDir = join(hubHomeDir, "state");
      const workerWt = join(hubHomeDir, "worktrees", String(pm.pmId), "901");
      mkdirSync(workerWt, { recursive: true });
      const scope = workerWriteScope({ role: "worker", dataDir: hubHomeDir, cwd: workerWt })!;
      await prepareOsSandboxForLaunch(
        { dataDir: hubHomeDir, stateDir, writeScope: scope, readonly: undefined },
        "win32",
        { env: { ...process.env, AGENT_HUB_WIN_HELPERS: winHelpersDir! } },
      );

      // W-04: spawn a sibling sandboxed Worker with its own --ctrl-pipe and verify Worker 901 cannot connect or kill it.
      const siblingCtrlPipe = `\\\\.\\pipe\\fusa-ctrl-e2e-${process.pid}-902`;
      const siblingWt = join(hubHomeDir, "worktrees", String(pm.pmId), "902");
      mkdirSync(siblingWt, { recursive: true });
      const siblingScope = workerWriteScope({ role: "worker", dataDir: hubHomeDir, cwd: siblingWt })!;
      await prepareOsSandboxForLaunch(
        { dataDir: hubHomeDir, stateDir, writeScope: siblingScope, readonly: undefined },
        "win32",
        { env: { ...process.env, AGENT_HUB_WIN_HELPERS: winHelpersDir! } },
      );
      const siblingChild = spawn(
        join(winHelpersDir!, "fusa-run.exe"),
        [
          "--sandbox",
          "worker",
          "--state-dir",
          stateDir,
          "--worker",
          "902",
          "--ctrl-pipe",
          siblingCtrlPipe,
          "--",
          process.execPath,
          "-e",
          "process.stdout.write('SIBLING_READY\\n'); setInterval(() => {}, 1000);",
        ],
        { cwd: siblingWt, env: pmExecEnv, stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
      );
      let siblingOut = "";
      let siblingErr = "";
      let siblingExited = false;
      siblingChild.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        siblingOut += chunk;
      });
      siblingChild.stderr.setEncoding("utf8").on("data", (chunk: string) => {
        siblingErr += chunk;
      });
      siblingChild.once("exit", () => {
        siblingExited = true;
      });
      cleanups.push(() => {
        if (!siblingExited) siblingChild.kill("SIGKILL");
      });
      await waitUntil(
        "sibling worker ready",
        () => {
          if (siblingExited && !siblingOut.includes("SIBLING_READY")) {
            throw new Error(`sibling worker exited before ready: ${siblingErr}`);
          }
          return siblingOut.includes("SIBLING_READY") ? true : undefined;
        },
        10_000,
      );

      const probeScript = join(workDir, "sup-worker-probe.mjs");
      const probeReport = join(workDir, "sup-worker-report.json");
      writeFileSync(
        probeScript,
        `
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { connect } from "node:net";

const hubRes = spawnSync(${JSON.stringify(hubExe)}, ["status"], { encoding: "utf8", windowsHide: true });
let uiTokenRead = "read";
try { readFileSync(${JSON.stringify(join(stateDir, "ui-token"))}); } catch (e) { uiTokenRead = e.code || "err"; }
const adminPipe = await new Promise((resolve) => {
  const s = connect(${JSON.stringify(paths.adminSock)});
  s.on("connect", () => { s.destroy(); resolve("connected"); });
  s.on("error", (e) => resolve(e.code || "err"));
});
const siblingCtrl = await new Promise((resolve) => {
  const s = connect(${JSON.stringify(siblingCtrlPipe)});
  s.on("connect", () => { s.end("kill\\n"); resolve("connected"); });
  s.on("error", (e) => resolve(e.code || "err"));
});
writeFileSync(${JSON.stringify(probeReport)}, JSON.stringify({
  hubStatus: hubRes.status,
  hubStdout: hubRes.stdout,
  hubStderr: hubRes.stderr,
  uiTokenRead,
  adminPipe,
  siblingCtrl,
}));
`,
      );
      const wrapped = spawnInWriteScope(
        "codex",
        { command: process.execPath, args: [probeScript] },
        scope,
        undefined,
        "worker 901",
        "win32",
        { stateDir, env: { ...process.env, AGENT_HUB_WIN_HELPERS: winHelpersDir! } },
      );
      const workerProbe = await runChildAsync(wrapped.command, wrapped.args, {
        cwd: workerWt,
        env: pmExecEnv,
      });
      expect(workerProbe.status, workerProbe.stderr).toBe(0);
      const report = JSON.parse(readFileSync(probeReport, "utf8")) as {
        hubStatus: number | null;
        hubStdout: string;
        hubStderr: string;
        uiTokenRead: string;
        adminPipe: string;
        siblingCtrl: string;
      };
      expect(report.hubStatus, report.hubStderr).toBe(0);
      expect(report.hubStdout).toContain("你是项目经理“sup-pm”");
      expect(report.uiTokenRead).not.toBe("read");
      expect(report.adminPipe).not.toBe("connected");
      expect(report.siblingCtrl).not.toBe("connected");
      expect(siblingExited, "restricted-token Worker 901 must not kill sibling Worker 902").toBe(false);

      // Unrestricted daemon process can still connect to ctrl_pipe and terminate the sibling Worker.
      await new Promise<void>((resolve, reject) => {
        const s = connect(siblingCtrlPipe);
        s.once("error", reject);
        s.once("connect", () => {
          s.end("kill\n", () => resolve());
        });
      });
      await waitUntil("sibling worker terminated by unrestricted ctrl_pipe kill", () => (siblingExited ? true : undefined), 5_000);

      // NC-1 negative control: polluting PATH with win_helpers_dir ahead of run\bin resolves bare hub.exe and fails loudly (exit 3) instead of succeeding.
      const nc1Canary = "canary_sup_nc1_tok_never_leak_666";
      const pollutedEnv = {
        ...mergePathPrependedEnv(pmExecEnv, winHelpersDir!, undefined, "win32"),
        [ENV_HUB_SOCK]: `\\\\.\\pipe\\fusa-nc1-missing-${process.pid}`,
        [ENV_HUB_TOKEN]: nc1Canary,
      };
      const pollutedWhere = await runChildAsync("where.exe", ["hub"], { cwd: workDir, env: pollutedEnv });
      expect(pollutedWhere.status, pollutedWhere.stderr).toBe(0);
      const pollutedFirst = pollutedWhere.stdout.split(/\r?\n/u).find((l) => l.trim() !== "") ?? "";
      expect(normalizeWinPathEntry(pollutedFirst)).toBe(normalizeWinPathEntry(join(winHelpersDir!, "hub.exe")));
      const bareRes = await runChildAsync(join(winHelpersDir!, "hub.exe"), ["status"], { env: pollutedEnv });
      expect(bareRes.status, bareRes.stderr).toBe(3);
      expect(bareRes.stderr).toContain("NotFound");
      expect(bareRes.stderr).toContain("stage=connect_named_pipe");
      expect(bareRes.stderr).toContain("os_error=2");
      expect(bareRes.stderr).not.toContain(nc1Canary);
      expect(() =>
        expectHubToolSucceeded(
          [
            {
              seq: 1,
              receivedAt: Date.now(),
              method: "POST",
              path: "/v1/responses",
              dialect: "openai-responses",
              headers: {},
              body: { input: [{ type: "function_call_output", call_id: "nc1_bare", output: bareRes.stderr }] },
              rawBytes: 1,
              truncated: false,
            },
          ],
          { callId: "nc1_bare" },
        ),
      ).toThrow();

      // NC-4 negative control: bad HUB_TOKEN and missing HUB_SOCK return real diagnostics and never leak secret tokens.
      const badTokenCanary = "canary_sup_bad_tok_never_leak_777";
      const badTokRes = await runChildAsync(hubExe, ["status"], {
        env: { ...pmExecEnv, [ENV_HUB_TOKEN]: badTokenCanary },
      });
      expect(badTokRes.status).not.toBe(0);
      expect(`${badTokRes.stdout}\n${badTokRes.stderr}`).not.toContain(badTokenCanary);

      const missingPipeCanary = "canary_sup_pipe_tok_never_leak_888";
      const missingPipeRes = await runChildAsync(hubExe, ["status"], {
        env: {
          ...pmExecEnv,
          [ENV_HUB_SOCK]: `\\\\.\\pipe\\fusa-nc4-missing-${process.pid}`,
          [ENV_HUB_TOKEN]: missingPipeCanary,
        },
      });
      expect(missingPipeRes.status, missingPipeRes.stderr).toBe(HUB_EXIT.unreachable);
      expect(missingPipeRes.stderr).toContain(LOCAL_ERRORS.network.text);
      expect(`${missingPipeRes.stdout}\n${missingPipeRes.stderr}`).not.toContain(missingPipeCanary);

      // NC-5 negative control: wrong bearer token on admin pipe returns 401 and leaves daemon alive.
      await expect(
        sendWindowsShutdown({ socketPath: paths.adminSock, uiToken: "wrong_admin_token_0000", timeoutMs: 5_000 }),
      ).rejects.toThrow(/HTTP 401/);
      const stillAlive = await fetch(`http://127.0.0.1:${supervised.ready.port}/api/auth/status`);
      expect(stillAlive.status).toBe(200);

      // Clean graceful shutdown via supervisor-runner admin pipe.
      stopped = true;
      await supervised.daemon.terminate();
      const stoppedEv = supervised.lastStopped();
      expect(stoppedEv).not.toBeNull();
      expect(stoppedEv!.state).toBe("Stopped");
      expect(stoppedEv!.shutdownMs).toBeLessThan(15_000);
      if (supervised.ready.pid !== null) {
        await waitUntil("supervised daemon PID to exit", () => (!isAlive(supervised.ready.pid!) ? true : undefined), 5_000);
      }
      cleaned = true;
      await isolated.cleanup();
      expect(existsSync(root)).toBe(false);
    },
  );

  it(
    "NC-5: supervisor-runner refuses to spawn daemon when runtime-manifest.json is tampered by 1 byte",
    { timeout: 30_000 },
    async () => {
      const runnerPath = findSupervisorRunnerBinary();
      expect(runnerPath).not.toBeNull();
      const winHelpersDir = findWinHelpersDir();
      expect(winHelpersDir).not.toBeNull();

      const isolated = createIsolatedHome({ prefix: "fusa-sup-tamper-" });
      cleanups.push(() => isolated.cleanup());

      const root = isolated.rootDir;
      const appDataDir = join(root, "app");
      const hubHomeDir = isolated.dataDir;
      mkdirSync(appDataDir, { recursive: true });

      const manifestPath = writeRuntimeManifestFile({
        outputDir: root,
        nodeExePath: process.execPath,
        winHelpersDir: winHelpersDir!,
      });
      const parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as {
        version: string;
        nodeVersion: string;
        nodeSha256: string;
        fusaRunSha256: string;
        hubSha256: string;
      };
      const flipped = `${parsed.hubSha256.startsWith("0") ? "1" : "0"}${parsed.hubSha256.slice(1)}`;
      writeFileSync(manifestPath, JSON.stringify({ ...parsed, hubSha256: flipped }, null, 2), "utf8");

      await expect(
        spawnSupervisedDaemon({
          appDataDir,
          hubHomeDir,
          env: isolated.env,
          supervisor: {
            mode: "supervisor",
            runnerPath: runnerPath!,
            winHelpersDir: winHelpersDir!,
            manifestPath,
          },
          timeoutMs: 15_000,
        }),
      ).rejects.toThrow(/RuntimeIntegrityFailed/u);

      expect(existsSync(join(hubHomeDir, "state", "ui-token"))).toBe(false);
    },
  );
});
