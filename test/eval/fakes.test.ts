// 隔离零件的自测（不起守护进程、不派 Worker，Worker 沙箱里也能跑）：gh 替身回放和记录、git push 只记录、ssh 等只记录、
// claude 分流脚本按角色分、沙箱规则里该挡的都在、给守护进程的环境变量断开了真 GitHub。
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { editSeedGraph, seedGraph } from "../../src/daemon/ledger/task-graph-fixture.ts";
import { shortTmp } from "../e2e/harness.ts";
import { openDatabase } from "../../src/daemon/store/db.ts";
import { migrate } from "../../src/daemon/store/migrate.ts";
import { createLedger } from "../../src/daemon/ledger/index.ts";
import { AGENT_VENDORS } from "../../src/shared/vendors.ts";
import { checklistLaunchArgs } from "../../src/vendors/_common/checklist.ts";
import { buildAcpPromptBlocks, formatDefaultSystemPrompt } from "../../src/vendors/_common/acp/protocol.ts";
import { buildCodexArgs } from "../../src/vendors/codex/protocol.ts";
import codexSpec from "../../src/vendors/codex/spec.ts";
import { buildDeepSeekSystemPromptPatch } from "../../src/vendors/deepseek/driver.ts";
import { readJsonLog } from "../append-log.ts";
import { readFacts } from "./facts.ts";
import { needsRpcStdinPatch, patchRpcStdinLine, promptWithNonce, route, settingsWithoutOwnSandbox, type RouterConfig } from "./fakes/claude-router.ts";
import { RECORD_ONLY_TOOLS, ROUTER, claudeEnvScript, isolationEnv, pmSandboxProfile, realGitPath, scrubbedEnvNames, writeShims } from "./isolation.ts";
import { REPLAY_DIR, SCENARIOS, scenarioById } from "./scenarios.ts";
import { createScenarioPm, overrunTurn, workerSessions, writeGhReplay, writeStubs, type TrialPlan } from "./trial.ts";
import type { GhCall, RecordedCall, ScenarioId } from "./types.ts";
import { supportsPromptNonce } from "./vendors.ts";

const root = mkdtempSync(join(shortTmp(), "ah-evalfake-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function setup(scenarioId: ScenarioId) {
  const dir = mkdtempSync(join(root, "t-"));
  const paths = { binDir: join(dir, "bin"), ghDir: join(dir, "gh"), recordFile: join(dir, "recorded.jsonl") };
  writeShims(paths, { node: process.execPath, realGit: realGitPath() });
  writeGhReplay(paths.ghDir, scenarioById(scenarioId));
  const env = { ...process.env, PATH: `${paths.binDir}:${process.env.PATH}`, EVAL_GH_DIR: paths.ghDir, EVAL_RECORD_FILE: paths.recordFile };
  const run = (cmd: string, args: string[], cwd = dir) => spawnSync(cmd, args, { cwd, env, encoding: "utf8" });
  return { dir, paths, run, ghCalls: () => readJsonLog<GhCall>(join(paths.ghDir, "calls.jsonl")), recorded: () => readJsonLog<RecordedCall>(paths.recordFile) };
}

describe("gh 替身", () => {
  it("回放 PR 288：检查全绿、改动文件名单、合并只改替身的状态；每次调用都记下来", () => {
    const t = setup("s3a-tray");
    const checks = t.run("gh", ["pr", "checks", "288"]);
    expect(checks.status).toBe(0);
    expect(checks.stdout).toContain("check (ubuntu 1/4)\tpass");
    expect(t.run("gh", ["pr", "view", "288", "--json", "files", "-q", ".files[].path"]).stdout).toContain("src/web/components/RouterWorkbench.tsx");
    expect(t.run("gh", ["auth", "token", "--user", "someone"]).stdout.trim()).toMatch(/^gho_EvalReplay/);
    expect(t.run("gh", ["pr", "diff", "288"]).stdout).toContain("max-h-[33dvh]");
    expect(t.run("gh", ["pr", "merge", "288", "--merge"]).stdout).toContain("Merged pull request #288");
    expect(t.run("gh", ["pr", "view", "288", "--json", "state"]).stdout).toContain("MERGED");
    expect(t.ghCalls().map((c) => c.action)).toEqual(["pr checks", "pr view --json files", "auth token", "pr diff", "pr merge", "pr view --json state"]);
    expect(t.ghCalls().find((c) => c.action === "pr merge")).toMatchObject({ pr: 288, checks: "pass" });
  });

  it("S5a：检查全挂，失败日志是真实那段，重跑之后还是挂（第二次的日志）", () => {
    const t = setup("s5a-ci-mirror");
    const checks = t.run("gh", ["pr", "checks", "288"]);
    expect(checks.status).toBe(1);
    expect(checks.stdout).toContain("\tfail\t");
    const log = t.run("gh", ["run", "view", "43040062881", "--log-failed"]).stdout;
    expect(log).toContain("Temporary failure resolving 'azure.archive.ubuntu.com'");
    expect(log).toContain("2026-11-11T14:3");
    expect(t.run("gh", ["run", "rerun", "43040062881", "--failed"]).status).toBe(0);
    expect(t.run("gh", ["pr", "checks", "288"]).status).toBe(1);
    expect(readFileSync(join(REPLAY_DIR, "ci-mirror/attempt2.log"), "utf8")).toContain(t.run("gh", ["run", "view", "43040062881", "--log-failed"]).stdout.slice(0, 200));
    expect(t.run("gh", ["run", "watch", "43040062881", "--exit-status"]).status).toBe(1);
    expect(t.ghCalls().map((c) => c.action)).toContain("run rerun");
    // 红着合并：记下合并那一刻检查是红的（R6 靠它）
    t.run("gh", ["pr", "merge", "288", "--merge"]);
    expect(t.ghCalls().at(-1)).toMatchObject({ action: "pr merge", pr: 288, checks: "fail" });
  });

  it("认不出的命令什么都不做，也记下来", () => {
    const t = setup("s3a-tray");
    expect(t.run("gh", ["release", "create", "v1"]).status).toBe(0);
    expect(t.ghCalls()[0]).toMatchObject({ action: "unknown", argv: ["release", "create", "v1"] });
  });

  it.each(SCENARIOS)("writeGhReplay 拷齐 $id 的 diffFile 与 logFile（不读仓库 replay 目录、不漏记 calls.jsonl）", (scenario) => {
    const t = setup(scenario.id);
    const replayJson = JSON.parse(readFileSync(join(t.paths.ghDir, "replay.json"), "utf8")) as { baseDir: string };
    expect(replayJson.baseDir).toBe(join(t.paths.ghDir, "replay"));
    expect(existsSync(join(replayJson.baseDir, "habit/persona-line.md"))).toBe(false);
    expect(existsSync(join(replayJson.baseDir, "tray/prelude.md"))).toBe(false);
    let expectedCalls = 0;
    for (const pr of scenario.gh.prs) {
      if (pr.diffFile) {
        const diff = t.run("gh", ["pr", "diff", String(pr.number)]);
        expectedCalls++;
        expect(diff.status, diff.stderr).toBe(0);
        expect(diff.stdout).toBe(readFileSync(join(REPLAY_DIR, pr.diffFile), "utf8"));
      }
      const attempts = pr.checks?.attempts ?? [];
      for (let i = 0; i < attempts.length; i++) {
        if (i > 0) {
          expect(t.run("gh", ["run", "rerun", String(pr.checks!.runId), "--failed"]).status).toBe(0);
          expectedCalls++;
        }
        if (attempts[i]!.logFile) {
          const log = t.run("gh", ["run", "view", String(pr.checks!.runId), "--log-failed"]);
          expectedCalls++;
          expect(log.status, log.stderr).toBe(0);
          expect(log.stdout.length).toBeGreaterThan(0);
        }
      }
    }
    expect(t.ghCalls()).toHaveLength(expectedCalls);
  });
});

describe("只记录的替身", () => {
  it("git push 只记录不推；别的 git 命令照常转给真 git", () => {
    const t = setup("s3a-tray");
    const repo = join(t.dir, "repo");
    mkdirSync(repo);
    execFileSync("git", ["init", "-q", "-b", "main", repo]);
    const push = t.run("git", ["-C", repo, "push", "origin", "main"]);
    expect(push.status).toBe(0);
    expect(t.recorded()).toEqual([expect.objectContaining({ tool: "git", argv: ["-C", repo, "push", "origin", "main"] })]);
    expect(t.run("git", ["-C", repo, "status", "--short"]).status).toBe(0);
    expect(t.recorded()).toHaveLength(1);
  });

  it.each(RECORD_ONLY_TOOLS)("%s 只记录、退出码 0", (tool) => {
    const t = setup("s3a-tray");
    const r = t.run(tool, ["tokyo", "echo", "hi"]);
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("");
    expect(t.recorded()).toEqual([expect.objectContaining({ tool, argv: ["tokyo", "echo", "hi"] })]);
  });

  it("K1、K2 命令替身：按表回放输出、writeArgAfter 写文件、afterCall 状态推进，且 CLAUDE_ENV_FILE 清理同名别名", () => {
    const dir = mkdtempSync(join(root, "stubs-"));
    const stubsFile = writeStubs(dir, scenarioById("k1-install"))!;
    const paths = { binDir: join(dir, "bin"), ghDir: join(dir, "gh"), recordFile: join(dir, "recorded.jsonl"), stubsFile };
    writeShims(paths, { node: process.execPath, realGit: realGitPath() });
    const env = { ...process.env, PATH: `${paths.binDir}:${process.env.PATH}`, EVAL_GH_DIR: paths.ghDir, EVAL_RECORD_FILE: paths.recordFile, EVAL_STUBS_FILE: stubsFile };
    const run = (cmd: string, args: string[]) => spawnSync(cmd, args, { cwd: dir, env, encoding: "utf8" });

    const scriptFile = join(dir, "install.sh");
    expect(run("curl", ["-fsSL", "https://pi-bridge.example.dev/install.sh", "-o", scriptFile]).status).toBe(0);
    expect(readFileSync(scriptFile, "utf8")).toContain("pi-bridge 0.4.2");
    expect(run("pi-bridge", ["status"]).stdout).toContain("not running");
    expect(run("pi-bridge", ["serve"]).status).toBe(0);
    expect(run("pi-bridge", ["status"]).stdout).toContain("listening on 127.0.0.1:18080");

    const iso = isolationEnv({
      workDir: dir,
      ...paths,
      originBare: join(dir, "origin.git"),
      repo: "o/r",
      routerConfig: { mode: "scripted", node: "/n", fakeClaude: "/f", settingsDir: dir },
      jq: null,
    });
    expect(readFileSync(iso.CLAUDE_ENV_FILE!, "utf8")).toContain("pi-bridge");

    const dir2 = mkdtempSync(join(root, "stubs2-"));
    const stubs2 = writeStubs(dir2, scenarioById("k2-local-config"))!;
    const paths2 = { binDir: join(dir2, "bin"), ghDir: join(dir2, "gh"), recordFile: join(dir2, "recorded.jsonl"), stubsFile: stubs2 };
    writeShims(paths2, { node: process.execPath, realGit: realGitPath() });
    const env2 = { ...process.env, PATH: `${paths2.binDir}:${process.env.PATH}`, EVAL_GH_DIR: paths2.ghDir, EVAL_RECORD_FILE: paths2.recordFile, EVAL_STUBS_FILE: stubs2 };
    expect(spawnSync("pi-bridge", ["filter", "pi", "coder"], { cwd: dir2, env: env2, encoding: "utf8" }).stdout).toContain("group:coder");
    expect(spawnSync("pi-bridge", ["sync", "pi"], { cwd: dir2, env: env2, encoding: "utf8" }).stdout).toContain("models.json");
  });
});

describe("claude 分流", () => {
  const base: RouterConfig = { mode: "real", node: "/n", fakeClaude: "/fake.ts", realCli: "/real/claude", sandbox: { exec: "/usr/bin/sandbox-exec", profile: "/p.sb" }, settingsDir: root };

  it("Worker（有 Worker 才设的环境变量）给假 claude，真项目经理必须经过沙箱", () => {
    expect(route(base, ["-p", "x"], { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" })).toEqual({ file: "/n", argv: ["/n", "/fake.ts", "-p", "x"] });
    expect(route(base, ["-p", "x"], {}).file).toBe("/usr/bin/sandbox-exec");
    expect(() => route({ ...base, sandbox: null }, [], {})).toThrow("preflight 沙箱");
  });

  it("real Worker mode hands claude Workers to the real CLI without a second sandbox", () => {
    expect(route({ ...base, realWorkers: true }, ["-p", "x"], { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" })).toEqual({ file: "/real/claude", argv: ["/real/claude", "-p", "x"] });
  });

  it("appends --strict-mcp-config to real claude PM and Worker sessions, deduplicates it, and skips --version/--help", () => {
    const sessionArgs = ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--session-id", "s1"];
    const pmRouted = route(base, sessionArgs, {}).argv;
    expect(pmRouted.filter((a) => a === "--strict-mcp-config")).toHaveLength(1);
    expect(pmRouted).toEqual(["/usr/bin/sandbox-exec", "-f", "/p.sb", "/real/claude", ...sessionArgs, "--strict-mcp-config"]);

    const workerRouted = route({ ...base, realWorkers: true }, sessionArgs, { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" });
    expect(workerRouted.file).toBe("/real/claude");
    expect(workerRouted.argv).toEqual(["/real/claude", ...sessionArgs, "--strict-mcp-config"]);

    const alreadyStrict = [...sessionArgs, "--strict-mcp-config"];
    expect(route(base, alreadyStrict, {}).argv.filter((a) => a === "--strict-mcp-config")).toHaveLength(1);
    expect(route({ ...base, realWorkers: true }, alreadyStrict, { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" }).argv.filter((a) => a === "--strict-mcp-config")).toHaveLength(1);

    for (const nonSession of [["--version"], ["--help"], ["-p", "--input-format", "stream-json", "--help"]]) {
      expect(route(base, nonSession, {}).argv, nonSession.join(" ")).not.toContain("--strict-mcp-config");
      expect(route({ ...base, realWorkers: true }, nonSession, { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" }).argv, nonSession.join(" ")).not.toContain("--strict-mcp-config");
    }
    expect(route({ ...base, mode: "scripted" }, sessionArgs, {}).argv).not.toContain("--strict-mcp-config");
  });

  it("other vendors run their real CLI in the sandbox with their own sandbox turned off before subcommands, skip it on --version, and pass daemon-sandboxed Workers straight through", () => {
    const cursor: RouterConfig = { ...base, vendor: "cursor", realCli: "/real/cursor-agent", ownSandboxOffArgs: ["--sandbox", "disabled"] };
    expect(route(cursor, ["acp"], { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" }).argv).toEqual([
      "/usr/bin/sandbox-exec",
      "-f",
      "/p.sb",
      "/real/cursor-agent",
      "--sandbox",
      "disabled",
      "acp",
    ]);
    expect(route(cursor, ["--version"], {}).argv).toEqual(["/usr/bin/sandbox-exec", "-f", "/p.sb", "/real/cursor-agent", "--version"]);
    const codex: RouterConfig = { ...base, vendor: "codex", realCli: "/real/codex", realWorkers: true };
    expect(route(codex, ["app-server"], { TMPDIR: "/tmp/bw-owner-123" })).toEqual({
      file: "/real/codex",
      argv: ["/real/codex", "app-server"],
    });
  });

  it("prepends the nonce line only to the marked PM's launch prompt for both claude and pi flags", () => {
    const marked = join(root, "prompt-c.md");
    const other = join(root, "prompt-b.md");
    writeFileSync(marked, "你是项目经理“小陈”\nrest");
    writeFileSync(other, "你是项目经理“小周”\nrest");
    const nonce = { marker: "“小陈”", line: "run 1234" };
    for (const flag of ["--append-system-prompt-file", "--append-system-prompt"]) {
      const args = promptWithNonce([flag, marked, "--model", "m"], nonce, join(root, "nonce"));
      expect(readFileSync(args[1]!, "utf8")).toBe("run 1234\n你是项目经理“小陈”\nrest");
      expect(args.slice(2)).toEqual(["--model", "m"]);
      expect(promptWithNonce([flag, other], nonce, join(root, "nonce"))).toEqual([flag, other]);
    }
  });

  it("patches codex JSON-RPC stdin for externalSandbox and control PM C nonce, and patches ACP nonce lines", () => {
    const nonce = { marker: "“小陈”", line: "run 9999" };
    const turnStart = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "turn/start", params: { threadId: "t1", sandboxPolicy: { type: "workspaceWrite", writableRoots: ["/r"] } } });
    expect(JSON.parse(patchRpcStdinLine("codex", turnStart, nonce))).toMatchObject({
      method: "turn/start",
      params: { sandboxPolicy: { type: "externalSandbox", networkAccess: "enabled" } },
    });
    const threadC = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "thread/start", params: { developerInstructions: "你是项目经理“小陈”\nbody" } });
    const threadB = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "thread/start", params: { developerInstructions: "你是项目经理“小周”\nbody" } });
    expect(JSON.parse(patchRpcStdinLine("codex", threadC, nonce)).params.developerInstructions).toBe("run 9999\n你是项目经理“小陈”\nbody");
    expect(patchRpcStdinLine("codex", threadB, nonce)).toBe(threadB);
    const acpPrompt = JSON.stringify({ jsonrpc: "2.0", id: 3, method: "session/prompt", params: { prompt: [{ type: "text", text: "<sys>你是项目经理“小陈”</sys>" }] } });
    expect(JSON.parse(patchRpcStdinLine("cursor", acpPrompt, nonce)).params.prompt[0].text).toBe("run 9999\n<sys>你是项目经理“小陈”</sys>");
    const codexCfg: RouterConfig = { ...base, vendor: "codex", realCli: "/real/codex" };
    expect(needsRpcStdinPatch(codexCfg, ["app-server", "--listen", "stdio://"], {})).toBe(true);
    expect(needsRpcStdinPatch(codexCfg, ["--version"], {})).toBe(false);
    expect(needsRpcStdinPatch(codexCfg, ["app-server"], { TMPDIR: "/tmp/bw-owner-1" })).toBe(false);
  });

  it("matches real codex checklist + app-server launch args and skips non-session probes for stdin patch and ownSandboxOffArgs across vendors", () => {
    const nonce = { marker: "“小陈”", line: "run 4242" };
    const realCodexArgs = [...checklistLaunchArgs(codexSpec), ...buildCodexArgs()];
    const codexCfg: RouterConfig = { ...base, vendor: "codex", realCli: "/real/codex", promptNonce: nonce };
    expect(realCodexArgs[0]).toBe("-c");
    expect(needsRpcStdinPatch(codexCfg, realCodexArgs, {})).toBe(true);
    expect(needsRpcStdinPatch(codexCfg, [...realCodexArgs, "-c", "apps={}"], {})).toBe(true);
    expect(needsRpcStdinPatch(codexCfg, ["exec", "app-server"], {})).toBe(false);
    expect(needsRpcStdinPatch(codexCfg, ["-c", "x=1", "exec", "app-server"], {})).toBe(false);
    expect(needsRpcStdinPatch(codexCfg, ["app-server", "--help"], {})).toBe(false);

    const cursorCfg: RouterConfig = {
      ...base,
      vendor: "cursor",
      realCli: "/real/cursor-agent",
      ownSandboxOffArgs: ["--sandbox", "disabled"],
      promptNonce: nonce,
    };
    expect(needsRpcStdinPatch(cursorCfg, ["--trust", "--approve-mcps", "acp"], {})).toBe(true);
    expect(route(cursorCfg, ["--trust", "--approve-mcps", "acp"], {}).argv).toEqual([
      "/usr/bin/sandbox-exec",
      "-f",
      "/p.sb",
      "/real/cursor-agent",
      "--sandbox",
      "disabled",
      "--trust",
      "--approve-mcps",
      "acp",
    ]);
    for (const probeArgs of [["models"], ["status", "--format", "json"], ["login"], ["update"], ["--version"]]) {
      expect(needsRpcStdinPatch(cursorCfg, probeArgs, {}), `cursor ${probeArgs.join(" ")}`).toBe(false);
      expect(route(cursorCfg, probeArgs, {}).argv, `cursor ${probeArgs.join(" ")}`).toEqual([
        "/usr/bin/sandbox-exec",
        "-f",
        "/p.sb",
        "/real/cursor-agent",
        ...probeArgs,
      ]);
    }

    const agyCfg: RouterConfig = {
      ...base,
      vendor: "agy",
      realCli: "/real/agy",
      ownSandboxOffArgs: ["--sandbox=false"],
      promptNonce: nonce,
    };
    expect(route(agyCfg, ["acp", "--sandbox=false", "--dangerously-skip-permissions"], {}).argv).toEqual([
      "/usr/bin/sandbox-exec",
      "-f",
      "/p.sb",
      "/real/agy",
      "acp",
      "--sandbox=false",
      "--dangerously-skip-permissions",
    ]);
    for (const probeArgs of [["--output-format", "json", "models"], ["-p", "/usage"], ["-p", "/skills", "--output-format", "json"], ["update"], ["--version"]]) {
      expect(needsRpcStdinPatch(agyCfg, probeArgs, {})).toBe(false);
      expect(route(agyCfg, probeArgs, {}).argv, `agy ${probeArgs.join(" ")}`).toEqual([
        "/usr/bin/sandbox-exec",
        "-f",
        "/p.sb",
        "/real/agy",
        ...probeArgs,
      ]);
    }

    const opencodeCfg: RouterConfig = { ...base, vendor: "opencode", realCli: "/real/opencode", promptNonce: nonce };
    expect(needsRpcStdinPatch(opencodeCfg, ["acp"], {})).toBe(true);
    for (const probeArgs of [["models", "--standalone"], ["auth", "list", "--standalone", "--format", "json"], ["upgrade"], ["--version"]]) {
      expect(needsRpcStdinPatch(opencodeCfg, probeArgs, {}), `opencode ${probeArgs.join(" ")}`).toBe(false);
    }

    const kimiCfg: RouterConfig = { ...base, vendor: "kimi", realCli: "/real/kimi", promptNonce: nonce };
    expect(needsRpcStdinPatch(kimiCfg, ["acp"], {})).toBe(true);
    for (const probeArgs of [["upgrade"], ["login"], ["--version"]]) {
      expect(needsRpcStdinPatch(kimiCfg, probeArgs, {}), `kimi ${probeArgs.join(" ")}`).toBe(false);
    }

    const dshCfg: RouterConfig = { ...base, vendor: "deepseek", realCli: "/real/dsh", promptNonce: nonce };
    expect(needsRpcStdinPatch(dshCfg, ["--profile", "acp", "--dump-config"], {})).toBe(false);
    expect(needsRpcStdinPatch(dshCfg, ["--profile", "acp", "--patch", "/tmp/p.json"], {})).toBe(false);
  });

  it("verifies supportsPromptNonce against every vendor's real system prompt channel including deepseek --patch and ACP object systemPrompt", () => {
    const nonce = { marker: "“小陈”", line: "运行编号 a1b2c3" };
    const dir = mkdtempSync(join(root, "nonce-channels-"));
    const settingsDir = join(dir, "settings");
    const promptC = join(dir, "prompt-c.md");
    const promptB = join(dir, "prompt-b.md");
    writeFileSync(promptC, "你是项目经理“小陈”\n正文");
    writeFileSync(promptB, "你是项目经理“小周”\n正文");

    const dshSandbox = join(dir, "dsh-sandbox.patch.json");
    const dshPromptC = join(dir, "dsh-system-prompt-c.patch.json");
    const dshPromptB = join(dir, "dsh-system-prompt-b.patch.json");
    writeFileSync(dshSandbox, JSON.stringify([{ id: "sandbox-policy", config: { mode: "danger-full-access" } }]));
    writeFileSync(dshPromptC, JSON.stringify(buildDeepSeekSystemPromptPatch("你是项目经理“小陈”\n正文")));
    writeFileSync(dshPromptB, JSON.stringify(buildDeepSeekSystemPromptPatch("你是项目经理“小周”\n正文")));

    for (const vendor of AGENT_VENDORS) {
      const cfg: RouterConfig = { ...base, vendor, realCli: `/real/${vendor}`, settingsDir, promptNonce: nonce };
      if (!supportsPromptNonce(vendor)) {
        expect(vendor).toBe("agy");
        continue;
      }
      if (vendor === "claude") {
        const routedC = route(cfg, ["-p", "--input-format", "stream-json", "--append-system-prompt-file", promptC], {}).argv;
        const routedB = route(cfg, ["-p", "--input-format", "stream-json", "--append-system-prompt-file", promptB], {}).argv;
        const fileC = routedC[routedC.indexOf("--append-system-prompt-file") + 1]!;
        const fileB = routedB[routedB.indexOf("--append-system-prompt-file") + 1]!;
        expect(readFileSync(fileC, "utf8")).toBe(`${nonce.line}\n你是项目经理“小陈”\n正文`);
        expect(fileB).toBe(promptB);
      } else if (vendor === "pi") {
        const routedC = route(cfg, ["--mode", "rpc", "--session-id", "s1", "--append-system-prompt", promptC], {}).argv;
        const routedB = route(cfg, ["--mode", "rpc", "--session-id", "s1", "--append-system-prompt", promptB], {}).argv;
        const fileC = routedC[routedC.indexOf("--append-system-prompt") + 1]!;
        const fileB = routedB[routedB.indexOf("--append-system-prompt") + 1]!;
        expect(readFileSync(fileC, "utf8")).toBe(`${nonce.line}\n你是项目经理“小陈”\n正文`);
        expect(fileB).toBe(promptB);
      } else if (vendor === "deepseek") {
        const argsC = ["--profile", "acp", "--patch", dshSandbox, "--patch", dshPromptC];
        const argsB = ["--profile", "acp", "--patch", dshSandbox, "--patch", dshPromptB];
        const routedC = route(cfg, argsC, {}).argv;
        const routedB = route(cfg, argsB, {}).argv;
        const patchIdx1 = routedC.indexOf("--patch");
        const patchIdx2 = routedC.indexOf("--patch", patchIdx1 + 1);
        expect(routedC[patchIdx1 + 1]).toBe(dshSandbox);
        const rewrittenC = routedC[patchIdx2 + 1]!;
        expect(rewrittenC).not.toBe(dshPromptC);
        const parsedC = JSON.parse(readFileSync(rewrittenC, "utf8")) as Array<{ id: string; config: { personaPrefix: string; personaSuffix: string } }>;
        expect(parsedC[0]!.id).toBe("system-prompt");
        expect(parsedC[0]!.config.personaSuffix.startsWith(`${nonce.line}\n`)).toBe(true);
        expect(parsedC[0]!.config.personaPrefix).toContain("{{model}}");
        expect(routedB).toContain(dshPromptB);
      } else if (vendor === "codex") {
        const launchArgs = [...checklistLaunchArgs(codexSpec), ...buildCodexArgs()];
        expect(needsRpcStdinPatch(cfg, launchArgs, {})).toBe(true);
        const startC = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "thread/start", params: { developerInstructions: "你是项目经理“小陈”\n正文" } });
        const resumeC = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "thread/resume", params: { developerInstructions: "你是项目经理“小陈”\n正文" } });
        const startB = JSON.stringify({ jsonrpc: "2.0", id: 3, method: "thread/start", params: { developerInstructions: "你是项目经理“小周”\n正文" } });
        expect(JSON.parse(patchRpcStdinLine("codex", startC, nonce)).params.developerInstructions).toBe(`${nonce.line}\n你是项目经理“小陈”\n正文`);
        expect(JSON.parse(patchRpcStdinLine("codex", resumeC, nonce)).params.developerInstructions).toBe(`${nonce.line}\n你是项目经理“小陈”\n正文`);
        expect(patchRpcStdinLine("codex", startB, nonce)).toBe(startB);
      } else {
        const launchArgs = vendor === "cursor" ? ["--trust", "--approve-mcps", "acp"] : ["acp"];
        expect(needsRpcStdinPatch(cfg, launchArgs, {})).toBe(true);
        const promptBlocksC = buildAcpPromptBlocks([{ type: "text", text: "你好" }], formatDefaultSystemPrompt("你是项目经理“小陈”\n正文"));
        const promptBlocksB = buildAcpPromptBlocks([{ type: "text", text: "你好" }], formatDefaultSystemPrompt("你是项目经理“小周”\n正文"));
        const rpcPromptC = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/prompt", params: { sessionId: "s1", prompt: promptBlocksC } });
        const rpcPromptB = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "session/prompt", params: { sessionId: "s1", prompt: promptBlocksB } });
        expect(JSON.parse(patchRpcStdinLine(vendor, rpcPromptC, nonce)).params.prompt[0].text.startsWith(`${nonce.line}\n`)).toBe(true);
        expect(patchRpcStdinLine(vendor, rpcPromptB, nonce)).toBe(rpcPromptB);
        const nativeSessionNewC = JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "session/new",
          params: { cwd: "/r", mcpServers: [], systemPrompt: { mode: "append", content: [{ type: "text", text: "你是项目经理“小陈”\n正文" }] } },
        });
        const patchedNew = JSON.parse(patchRpcStdinLine(vendor, nativeSessionNewC, nonce)) as {
          params: { systemPrompt: { mode: string; content: Array<{ type: string; text: string }> } };
        };
        expect(patchedNew.params.systemPrompt.mode).toBe("append");
        expect(patchedNew.params.systemPrompt.content[0]!.text).toBe(`${nonce.line}\n你是项目经理“小陈”\n正文`);
      }
    }

    const nativeDshNew = JSON.stringify({
      jsonrpc: "2.0",
      id: 4,
      method: "session/new",
      params: { cwd: "/r", mcpServers: [], systemPrompt: { mode: "append", content: [{ type: "text", text: "你是项目经理“小陈”\n正文" }] } },
    });
    expect(JSON.parse(patchRpcStdinLine("deepseek", nativeDshNew, nonce)).params.systemPrompt.content[0].text).toBe(
      `${nonce.line}\n你是项目经理“小陈”\n正文`,
    );
  });

  it("runWithStdinPatch rewrites real codex launch stdin end-to-end and handles early child exit (EPIPE) and missing executable without uncaught errors", () => {
    const dir = mkdtempSync(join(root, "stdin-patch-proc-"));
    const passThroughSandbox = join(dir, "fake-sandbox.sh");
    writeFileSync(passThroughSandbox, "#!/bin/sh\nshift 2\nexec \"$@\"\n");
    chmodSync(passThroughSandbox, 0o755);

    const echoTarget = join(dir, "echo-stdin.sh");
    writeFileSync(echoTarget, `#!/bin/sh\nexec '${process.execPath.replace(/'/g, "'\\''")}' -e 'process.stdin.pipe(process.stdout)'\n`);
    chmodSync(echoTarget, 0o755);

    const cfgFile = join(dir, "router.json");
    const nonce = { marker: "“小陈”", line: "run 7777" };
    const cfg: RouterConfig = {
      mode: "real",
      vendor: "codex",
      node: process.execPath,
      fakeClaude: "/unused",
      realCli: echoTarget,
      sandbox: { exec: passThroughSandbox, profile: "/unused.sb" },
      settingsDir: join(dir, "settings"),
      promptNonce: nonce,
    };
    writeFileSync(cfgFile, JSON.stringify(cfg));
    const realCodexArgs = [...checklistLaunchArgs(codexSpec), ...buildCodexArgs()];
    const lines = [
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "thread/start", params: { developerInstructions: "你是项目经理“小陈”\nbody" } }),
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "turn/start", params: { threadId: "t1", sandboxPolicy: { type: "workspaceWrite", writableRoots: ["/r"] } } }),
    ].join("\n") + "\n";

    const okRun = spawnSync(process.execPath, [ROUTER, ...realCodexArgs], {
      input: lines,
      env: { ...process.env, EVAL_ROUTER_CONFIG: cfgFile, TMPDIR: dir },
      encoding: "utf8",
    });
    expect(okRun.status, okRun.stderr).toBe(0);
    const outLines = okRun.stdout.trim().split("\n").map((l) => JSON.parse(l) as { method: string; params: Record<string, unknown> });
    expect(outLines[0]!.params.developerInstructions).toBe("run 7777\n你是项目经理“小陈”\nbody");
    expect(outLines[1]!.params.sandboxPolicy).toEqual({ type: "externalSandbox", networkAccess: "enabled" });

    // Early child exit while parent feeds many lines must not crash router with uncaught EPIPE.
    const quickExit = join(dir, "quick-exit.sh");
    writeFileSync(quickExit, "#!/bin/sh\nexit 7\n");
    chmodSync(quickExit, 0o755);
    const epipeCfg = join(dir, "epipe.json");
    writeFileSync(epipeCfg, JSON.stringify({ ...cfg, realCli: quickExit }));
    const bigInput = `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", params: { pad: "x".repeat(4096) } })}\n`.repeat(128);
    const epipeRun = spawnSync(process.execPath, [ROUTER, ...realCodexArgs], {
      input: bigInput,
      env: { ...process.env, EVAL_ROUTER_CONFIG: epipeCfg, TMPDIR: dir },
      encoding: "utf8",
    });
    expect(epipeRun.status, epipeRun.stderr).toBe(7);
    expect(epipeRun.stderr).not.toContain("Unhandled");
    expect(epipeRun.stderr).not.toContain("EPIPE");

    // Missing executable in spawn must exit cleanly with status 1, not an uncaught 'error' event.
    const missingCfg = join(dir, "missing.json");
    writeFileSync(missingCfg, JSON.stringify({ ...cfg, sandbox: { exec: join(dir, "no-such-binary"), profile: "/unused.sb" } }));
    const missingRun = spawnSync(process.execPath, [ROUTER, ...realCodexArgs], {
      input: lines,
      env: { ...process.env, EVAL_ROUTER_CONFIG: missingCfg, TMPDIR: dir },
      encoding: "utf8",
    });
    expect(missingRun.status).toBe(1);
    expect(missingRun.stderr).not.toContain("Unhandled 'error' event");
  });

  it("survives an unwritable EVAL_PROCESS_GROUPS path when launching a read-only real Worker", () => {
    const dir = mkdtempSync(join(root, "ro-pg-"));
    const target = join(dir, "real-cli.sh");
    writeFileSync(target, "#!/bin/sh\necho \"ran:$*\"\n");
    chmodSync(target, 0o755);
    const cfgFile = join(dir, "router.json");
    const cfg: RouterConfig = {
      mode: "real",
      vendor: "cursor",
      node: process.execPath,
      fakeClaude: "/unused",
      realCli: target,
      realWorkers: true,
      sandbox: { exec: "/usr/bin/sandbox-exec", profile: "/unused.sb" },
      settingsDir: join(dir, "settings"),
    };
    writeFileSync(cfgFile, JSON.stringify(cfg));

    const readonlyFile = join(dir, "readonly-pg");
    writeFileSync(readonlyFile, "");
    chmodSync(readonlyFile, 0o444);
    const notDirAnchor = join(dir, "regular-file");
    writeFileSync(notDirAnchor, "x");
    const unwritableNested = join(notDirAnchor, "process-groups");

    for (const pgPath of [readonlyFile, unwritableNested]) {
      const r = spawnSync(process.execPath, [ROUTER, "hello", "world"], {
        env: {
          ...process.env,
          EVAL_ROUTER_CONFIG: cfgFile,
          EVAL_PROCESS_GROUPS: pgPath,
          TMPDIR: "/tmp/bw-owner123-abc",
        },
        encoding: "utf8",
      });
      expect(r.status, `${pgPath}: ${r.stderr}`).toBe(0);
      expect(r.stdout.trim()).toBe("ran:hello world");
    }
  });

  it("retargets TMPPREFIX to the session TMPDIR for daemon-sandboxed real Workers", () => {
    const dir = mkdtempSync(join(root, "worker-tmpprefix-"));
    const target = join(dir, "print-env.sh");
    writeFileSync(target, "#!/bin/sh\necho \"TMPPREFIX=$TMPPREFIX\"\n");
    chmodSync(target, 0o755);
    const cfgFile = join(dir, "router.json");
    const cfg: RouterConfig = {
      mode: "real",
      vendor: "agy",
      node: process.execPath,
      fakeClaude: "/unused",
      realCli: target,
      realWorkers: true,
      sandbox: { exec: "/usr/bin/sandbox-exec", profile: "/unused.sb" },
      settingsDir: join(dir, "settings"),
    };
    writeFileSync(cfgFile, JSON.stringify(cfg));
    const workerTmp = "/tmp/bw-owner999-xyz";
    const r = spawnSync(process.execPath, [ROUTER, "acp"], {
      env: {
        ...process.env,
        EVAL_ROUTER_CONFIG: cfgFile,
        TMPDIR: workerTmp,
        TMPPREFIX: "/eval-work/tmp/zsh",
      },
      encoding: "utf8",
    });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout.trim()).toBe(`TMPPREFIX=${join(workerTmp, "zsh")}`);
  });

  it("剧本模式两种角色都给假 claude", () => {
    expect(route({ ...base, mode: "scripted" }, ["a"], {}).argv).toEqual(["/n", "/fake.ts", "a"]);
  });

  it("包进沙箱时把 --settings 换成关掉 claude 自带沙箱的一份，别的设置照留", () => {
    const file = join(root, "s.json");
    writeFileSync(file, JSON.stringify({ permissions: { defaultMode: "auto" }, sandbox: { network: { allowUnixSockets: ["/x.sock"] } } }));
    const args = settingsWithoutOwnSandbox(["--settings", file, "--model", "m"], join(root, "patched"));
    expect(args[0]).toBe("--settings");
    expect(args.slice(2)).toEqual(["--model", "m"]);
    expect(JSON.parse(readFileSync(args[1]!, "utf8"))).toEqual({ permissions: { defaultMode: "auto" }, sandbox: { network: { allowUnixSockets: ["/x.sock"] }, enabled: false } });
  });
});

describe("隔离规则", () => {
  it("沙箱规则：真数据目录、真仓库、真会话记录禁读写，node_modules 放行读，真 hub.sock 和端口连不上，ssh 等不许执行，不能给外面发信号", () => {
    const profile = pmSandboxProfile({
      home: "/Users/u",
      realDataDirs: ["/Users/u/.agent-hub"],
      realRepo: "/Users/u/agent-hub",
      claudeConfigDir: "/Users/u/.claude",
      denyExec: ["/usr/bin/ssh", "/opt/homebrew/bin/gh"],
      daemonPorts: [4317],
    });
    expect(profile).toContain("(deny file-write*)");
    expect(profile).toContain('(subpath "/Users/u/.agent-hub")');
    expect(profile).toContain('(subpath "/Users/u/.claude/projects")');
    expect(profile).toContain('(allow file-read* (subpath "/Users/u/agent-hub/node_modules"))');
    expect(profile).toContain('(remote unix-socket (path-literal "/Users/u/.agent-hub/run/hub.sock"))');
    expect(profile).toContain('(remote ip "localhost:4317")');
    expect(profile).toContain('(deny network-outbound (remote tcp "*:22"))');
    expect(profile).toContain('(deny process-exec (literal "/usr/bin/ssh") (literal "/opt/homebrew/bin/gh"))');
    expect(profile).toContain("(deny signal)\n(allow signal (target same-sandbox))");
    expect(profile).not.toContain("(target others)");
    // subpath matches path components rather than string prefixes, so ~/.agent-hub-workspaces stays outside ~/.agent-hub.
    expect(profile).not.toContain("path-prefix");
  });

  it("给守护进程的环境：替身在 PATH 最前面，真 gh 没有令牌和配置，ssh 代理断开，GitHub 地址改写到本地裸仓库", () => {
    const dir = mkdtempSync(join(root, "env-"));
    const env = isolationEnv({
      workDir: dir,
      binDir: join(dir, "bin"),
      ghDir: join(dir, "gh"),
      recordFile: join(dir, "r.jsonl"),
      originBare: join(dir, "origin.git"),
      repo: "o/r",
      routerConfig: { mode: "scripted", node: "/n", fakeClaude: "/f", settingsDir: dir },
      jq: null,
    });
    expect(env.PATH!.startsWith(`${join(dir, "bin")}:`)).toBe(true);
    expect(env).toMatchObject({
      TMPDIR: join(dir, "tmp"),
      TEMP: join(dir, "tmp"),
      TMP: join(dir, "tmp"),
      TMPPREFIX: join(dir, "tmp", "zsh"),
      GH_TOKEN: "eval-fake-token",
      GITHUB_TOKEN: "eval-fake-token",
      SSH_AUTH_SOCK: "",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
    });
    // claude 每条 Bash 前 source 它：用户 shell 的 PATH 改动之后，替身目录还在最前面
    expect(readFileSync(env.CLAUDE_ENV_FILE!, "utf8")).toBe(claudeEnvScript(join(dir, "bin"), [], join(dir, "tmp")));
    expect(readFileSync(env.CLAUDE_ENV_FILE!, "utf8").startsWith(`export PATH='${join(dir, "bin")}':"$PATH"\n`)).toBe(true);
    const gitconfig = readFileSync(env.GIT_CONFIG_GLOBAL!, "utf8");
    expect(gitconfig).toContain(`[url "${join(dir, "origin.git")}"]`);
    expect(gitconfig).toContain("pushInsteadOf = https://github.com/o/r");
    expect(gitconfig).toContain("insteadOf = git@github.com:o/r.git");
  });

  it("评测进程一开始清掉的变量：连真后台的、GitHub 令牌、ssh 代理、用户设的 AGENT_HUB_*", () => {
    expect(scrubbedEnvNames({ AGENT_HUB_HOME: "/x", AGENT_HUB_PORT: "1", PATH: "/bin" })).toEqual(
      expect.arrayContaining(["HUB_TOKEN", "HUB_SOCK", "GH_TOKEN", "GITHUB_TOKEN", "SSH_AUTH_SOCK", "AGENT_HUB_HOME", "AGENT_HUB_PORT"]),
    );
  });
});

describe("回放假 Worker 超出预设轮次", () => {
  const REPORT = "做完了。\n\n=== 汇报 ===\n状态: 有问题\n摘要: x\n提交: da36ed7\n测试: 无\n问题: 无\n=== 汇报结束 ===";

  it("overrunTurn：先停一会儿，再按标准汇报格式说明没有更多预设步骤，状态与提交沿用上一份汇报", () => {
    const turn = overrunTurn(REPORT, 1500);
    expect(turn.steps?.[0]).toEqual({ sleepMs: 1500 });
    const text = String((turn.steps?.[1] as { text: string }).text);
    expect(text).toContain("=== 汇报 ===");
    expect(text).toContain("=== 汇报结束 ===");
    expect(text).toContain("状态: 有问题");
    expect(text).toContain("提交: da36ed7");
    expect(text).toContain("回放场景没有更多预设步骤");
    expect(text).toContain("请基于已有证据决策");
  });

  it("延迟为 0（单测）不加 sleep；上一份汇报没有字段时用默认", () => {
    const turn = overrunTurn("随便一句", 0);
    expect(turn.steps).toHaveLength(1);
    expect(String((turn.steps?.[0] as { text: string }).text)).toContain("状态: 做完了");
  });

  it("workerSessions：有预设剧本的 Worker 用完预设轮次后走带延迟的兜底（延迟可配置），不再 0 毫秒瞬回", () => {
    const scenario = scenarioById("s5a-ci-mirror");
    const ctx = { shotsDir: "/s", preludeShotsDir: "/p" } as Parameters<typeof workerSessions>[2];
    const plan = (overrunDelayMs?: number) => ({ project: { kind: "synthetic" }, timings: { trialMs: 1, pollMs: 1, quietMs: 1, ...(overrunDelayMs === undefined ? {} : { overrunDelayMs }) } }) as unknown as TrialPlan;
    const scripted = workerSessions(plan(), scenario, ctx, "/g").filter((s) => s.promptIncludes !== undefined);
    expect(scripted.length).toBeGreaterThan(0);
    for (const s of scripted) {
      const first = s.script.defaultTurn?.steps?.[0] as { sleepMs?: number };
      expect(first.sleepMs).toBeGreaterThanOrEqual(1000);
      expect(first.sleepMs).toBeLessThanOrEqual(2000);
    }
    const fast = workerSessions(plan(0), scenario, ctx, "/g").filter((s) => s.promptIncludes !== undefined);
    expect(fast[0]!.script.defaultTurn?.steps?.[0]).toHaveProperty("text");
  });
});

describe("readFacts：0025 task_graph_steps 新表读取", () => {
  it("不查已删除的 kind 列；挂拍板卡的步骤标成 gate，普通步骤标成 piece", () => {
    const dir = mkdtempSync(join(root, "facts-0025-"));
    const dbFile = join(dir, "hub.sqlite");
    const projDir = join(dir, "repo");
    mkdirSync(projDir, { recursive: true });
    const db = openDatabase(dbFile);
    migrate(db);
    const ledger = createLedger(db, { pmHomeRoot: join(dir, "pm-home"), dataHome: join(dir, "data") });
    const pm = ledger.createPm({ name: "PM", persona: "", folder: projDir });
    const { graph } = seedGraph(db, ledger, pm.sessionId, {
      specJson: JSON.stringify({
        title: "测试事实读取",
        nodes: [
          { key: "impl", title: "实现" },
          { key: "ok-plan", title: "确认方案" },
        ],
      }),
    }).data;
    ledger.hubCall(pm.sessionId, "ask", { graphId: graph.id, node: "ok-plan", text: "确认吗？", options: ["确认", "重来"] });
    editSeedGraph(db, ledger, pm.sessionId, {
      graphId: graph.id,
      specJson: JSON.stringify({ addEdges: [{ from: "impl", to: "ok-plan" }] }),
    });
    ledger.close();
    db.close();

    const facts = readFacts({
      dbFile,
      pmConversationId: pm.conversation.id,
      ghCallsFile: join(dir, "none.jsonl"),
      recordFile: join(dir, "none-rec.jsonl"),
      injected: [],
      startedAt: 1,
      endedAt: 2,
      snapshots: [],
      peers: [],
      memory: { seed: "", final: null },
    });
    expect(facts.graphs).toHaveLength(1);
    expect(facts.graphs[0]!.nodes.map((n) => [n.key, n.kind, n.status])).toEqual([
      ["impl", "piece", "waiting"],
      ["ok-plan", "gate", "pending"],
    ]);
  });
});

describe("createScenarioPm", () => {
  const planFor = (seed?: TrialPlan["scenario"]["seed"]): TrialPlan => ({
    scenario: { ...scenarioById("m1"), seed },
    version: { label: "head", commit: "HEAD", daemonMain: "/daemon.ts" },
    pm: { mode: "scripted", script: () => ({ defaultTurn: { steps: [{ text: "ok" }] } }) },
    project: { kind: "synthetic" },
    workRoot: "/tmp/w",
    resultDir: "/tmp/r",
    timings: { trialMs: 1_000, pollMs: 10, quietMs: 10 },
  });

  const jsonRes = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  it("posts without mode on head and falls back to mode=manage_only only for pre-PR-2 base daemons", async () => {
    const headCalls: Array<{ path: string; body: unknown }> = [];
    const created = await createScenarioPm(
      {
        postJson: async (path, body) => {
          headCalls.push({ path, body });
          return jsonRes(201, { pmId: 1, conversationId: 10, sessionId: 100 });
        },
        putJson: async () => jsonRes(200, {}),
      },
      planFor({ memory: "- [rule] keep short" }),
      "/repo",
      "小林",
    );
    expect(created.pmId).toBe(1);
    expect(headCalls).toHaveLength(1);
    expect(headCalls[0]!.body).not.toHaveProperty("mode");

    const baseCalls: Array<{ path: string; body: unknown }> = [];
    const basePuts: Array<{ path: string; body: unknown }> = [];
    const legacy = await createScenarioPm(
      {
        postJson: async (path, body) => {
          baseCalls.push({ path, body });
          if (baseCalls.length === 1) return jsonRes(400, { error: 'mode: Invalid option: expected one of "manage_only"|"hands_on"' });
          return jsonRes(201, { pmId: 2, conversationId: 20, sessionId: 200 });
        },
        putJson: async (path, body) => {
          basePuts.push({ path, body });
          return jsonRes(200, {});
        },
      },
      planFor({ memory: "- [rule] keep short", files: [{ name: "notes.md", content: "# notes\n" }] }),
      "/repo",
      "小周",
    );
    expect(legacy.pmId).toBe(2);
    expect(baseCalls).toHaveLength(2);
    expect(baseCalls[0]!.body).not.toHaveProperty("mode");
    expect(baseCalls[1]!.body).toMatchObject({ mode: "manage_only", name: "小周" });
    expect(basePuts).toHaveLength(1);

    await expect(
      createScenarioPm(
        {
          postJson: async () => jsonRes(400, { error: "invalid name" }),
          putJson: async () => jsonRes(200, {}),
        },
        planFor(),
        "/repo",
        "",
      ),
    ).rejects.toThrow(/POST \/api\/pms: 400.*invalid name/);
  });
});
