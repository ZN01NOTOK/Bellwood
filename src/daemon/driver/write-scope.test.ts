import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync, type Dirent } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { AGENT_VENDORS, DriverError, buildReadonlyPolicy, dataDirReadScope, workerWriteScope } from "../../shared/index.ts";
import { EXPECTED_PROBE_OUTPUT, makeSandboxDataDir, readProbeScript, writeProbeCli, type SandboxDataDir } from "./data-dir-fixture.ts";
import { agyReadonlySandboxInput } from "../../vendors/agy/readonly.ts";
import { piReadonlySandboxInput } from "../../vendors/pi/readonly.ts";
import { isAlive, signalChild, termGroupAfterExit, waitForExit } from "./process.ts";
import { FAKE_CLAUDE, makeHarness, realSleep, type Harness } from "./test-helpers.ts";
import {
  BWRAP,
  FUSA_RUN_EXE,
  OS_SANDBOX_BACKENDS,
  SANDBOX_EXEC,
  SECRET_SCAN_MAX_ENTRIES,
  SECRET_SCAN_MAX_MATCHES,
  SECRET_SCAN_MAX_MS,
  SecretScanError,
  WORKER_NEEDS_OS_SANDBOX_MESSAGE,
  WRITE_SCOPE_ENFORCERS,
  WSL_ISOLATED_DIRS,
  WSL_SANITIZED_ENV_VARS,
  bwrapArgs,
  bwrapProbeArgs,
  dataDirDenyList,
  expandWritableFileGlobs,
  formatWin32MxcLogLine,
  getWin32MxcSupportStatus,
  isolatedReadDirDenyList,
  osSandboxAvailable,
  parseWslDrvfsMounts,
  prepareOsSandboxForLaunch,
  readonlyBwrapArgs,
  readonlySandboxNeedsSecretScan,
  readonlySeatbeltDeviceRules,
  readonlySeatbeltProfile,
  registerWin32MxcReadonlyProvider,
  resetOsSandboxCacheForTest,
  scanSecretGlobs,
  secretGlobRegex,
  seatbeltProfile,
  spawnInWriteScope,
  toolLayerReadScope,
  wrapInOsSandbox,
  win32WorkerSandboxArgs,
  wrapInReadonlyOsSandbox,
  type ReadonlySandboxInput,
  type SpawnCommand,
} from "./write-scope.ts";
import {
  ENV_WIN_HELPERS,
  SECRET_SCAN_MAX_ENTRIES as LIMITS_SECRET_SCAN_MAX_ENTRIES,
  SECRET_SCAN_MAX_MATCHES as LIMITS_SECRET_SCAN_MAX_MATCHES,
  SECRET_SCAN_MAX_MS as LIMITS_SECRET_SCAN_MAX_MS,
  WIN_MXC_NEGATIVE_CACHE_TTL_MS,
  WIN_MXC_POSITIVE_CACHE_TTL_MS,
} from "../../shared/limits.ts";
import {
  buildWin32MxcFilesystemPolicy,
  isPathInsideOrEqual,
  probeWin32MxcSupport,
  resetVerifiedProtectedRootsForTest,
  resetWin32MxcCacheForTest,
  supportsWin32MxcNodeVersion,
  wrapReadonlyWithWin32Mxc,
  type MxcV1ProbeSurface,
} from "../platform/index.ts";
import { parseMxcRunnerCliArgs, startHubPipeLoopbackBridge } from "../platform/win32/mxc-runner.ts";
import { sandboxAllowsNestedSandbox } from "../../../test/sandbox-probes.ts";

const scope = { dataDir: "/Users/u/.agent-hub", writableDirs: ["/Users/u/.agent-hub/worktrees/1/2"], readScope: dataDirReadScope({ dataDir: "/Users/u/.agent-hub" }) };
const base = { command: "/bin/agent", args: ["--x", "y"] };
const canRunSandboxExec =
  process.platform === "darwin" &&
  sandboxAllowsNestedSandbox();
// 文件加载期直接跑一次真 bwrap 探测，不走 osSandboxAvailable()：否则会把模块级缓存提前置成 true，污染后面注入 probe 的用例
const canRunBwrap =
  process.platform === "linux" &&
  (() => {
    try {
      execFileSync(BWRAP, bwrapProbeArgs(), { stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  })();

describe("WRITE_SCOPE_ENFORCERS", () => {
  it("名单里的每家都有", () => {
    expect(Object.keys(WRITE_SCOPE_ENFORCERS).sort()).toEqual([...AGENT_VENDORS].sort());
  });

  it("项目经理（没有可写范围）每家都原样起", () => {
    for (const vendor of AGENT_VENDORS) expect(WRITE_SCOPE_ENFORCERS[vendor].spawnCommand(base, null, "darwin"), vendor).toEqual({ ...base, osSandboxed: false });
  });

  it("macOS 上包 sandbox-exec，Linux 上包 bwrap（codex 换 externalSandbox，不再自己起沙箱）；未支持系统不包", () => {
    const darwinOpts = { available: true };
    const linuxOpts = { available: true, uid: 1000, exists: () => true, realpath: (p: string) => p };
    const winOpts = { available: true, winHelperPath: "C:\\bin\\fusa-run.exe", stateDir: "C:\\state" };
    const wrappedDarwin = { command: SANDBOX_EXEC, args: ["-p", seatbeltProfile(scope), "/bin/agent", "--x", "y"], osSandboxed: true };
    const wrappedLinux = { command: BWRAP, args: bwrapArgs(base, scope, linuxOpts), osSandboxed: true };
    expect(wrapInOsSandbox(base, scope, "darwin", darwinOpts)).toEqual(wrappedDarwin);
    expect(wrapInOsSandbox(base, scope, "linux", linuxOpts)).toEqual(wrappedLinux);
    expect(wrapInOsSandbox(base, scope, "win32", winOpts)).toEqual({
      command: "C:\\bin\\fusa-run.exe",
      args: ["--sandbox", "worker", "--state-dir", "C:\\state", "--worker", "2", "--", "/bin/agent", "--x", "y"],
      osSandboxed: true,
    });
    expect(wrapInOsSandbox(base, scope, "linux", { available: false })).toEqual({ ...base, osSandboxed: false });
    expect(wrapInOsSandbox(base, scope, "win32", { available: false })).toEqual({ ...base, osSandboxed: false });
    expect(wrapInOsSandbox(base, scope, "freebsd")).toEqual({ ...base, osSandboxed: false });
    expect(Object.keys(OS_SANDBOX_BACKENDS).sort()).toEqual(["darwin", "linux", "win32"]);
    for (const vendor of AGENT_VENDORS) {
      const off = WRITE_SCOPE_ENFORCERS[vendor].ownSandboxOffArgs;
      expect(WRITE_SCOPE_ENFORCERS[vendor].spawnCommand(base, scope, "darwin", darwinOpts), vendor).toEqual({
        ...wrappedDarwin,
        args: ["-p", seatbeltProfile(scope), "/bin/agent", ...off, "--x", "y"],
      });
      expect(WRITE_SCOPE_ENFORCERS[vendor].spawnCommand(base, scope, "linux", linuxOpts), vendor).toEqual({
        command: BWRAP,
        args: bwrapArgs({ command: "/bin/agent", args: [...off, "--x", "y"] }, scope, linuxOpts),
        osSandboxed: true,
      });
      expect(WRITE_SCOPE_ENFORCERS[vendor].spawnCommand(base, scope, "linux", { available: false }), vendor).toEqual({ ...base, osSandboxed: false });
    }
    // 包进去的进程不能再开自带的沙箱：agy 在命令行上关（claude 在设置文件、codex 在 sandboxPolicy 里关）
    expect(WRITE_SCOPE_ENFORCERS.agy.ownSandboxOffArgs).toEqual(["--sandbox=false"]);
    expect(
      WRITE_SCOPE_ENFORCERS.agy
        .spawnCommand({ command: "/bin/agy", args: ["acp", "--sandbox=false", "--dangerously-skip-permissions"] }, scope, "darwin", darwinOpts)
        .args.filter((a) => a === "--sandbox=false"),
    ).toHaveLength(1);
    expect(WRITE_SCOPE_ENFORCERS.claude.ownSandboxOffArgs).toEqual([]);
    expect(WRITE_SCOPE_ENFORCERS.codex.ownSandboxOffArgs).toEqual([]);
  });
});

describe("osSandboxAvailable（探测与单向缓存）", () => {
  afterEach(() => resetOsSandboxCacheForTest());

  it("Linux 探测：只缓存 true，不缓存 false（跑完 linux-sandbox-setup.sh 后下次派活立即生效）", () => {
    expect(bwrapProbeArgs(1000)).toEqual([
      "--unshare-user",
      "--disable-userns",
      "--unshare-pid",
      "--bind",
      "/",
      "/",
      "--proc",
      "/proc",
      "--dev-bind",
      "/dev",
      "/dev",
      "--perms",
      "0700",
      "--tmpfs",
      "/run/user/1000",
      "--",
      "/bin/true",
    ]);
    let probes = 0;
    let ready = false;
    const probe = () => {
      probes++;
      return ready;
    };
    expect(osSandboxAvailable("linux", { probe })).toBe(false);
    expect(osSandboxAvailable("linux", { probe })).toBe(false);
    expect(probes).toBe(2); // false 不缓存，每次重测

    ready = true;
    expect(osSandboxAvailable("linux", { probe })).toBe(true);
    expect(osSandboxAvailable("linux", { probe })).toBe(true);
    expect(probes).toBe(3); // true 命中模块级缓存，后续 0 开销
  });

  it("注入的 probe 不读别的探测留下的 true：先跑过返回 true 的 probe，再换返回 false 的 probe 仍按它返回 false", () => {
    let yesCalls = 0;
    const yes = () => {
      yesCalls++;
      return true;
    };
    expect(osSandboxAvailable("linux", { probe: yes })).toBe(true);
    expect(osSandboxAvailable("linux", yes)).toBe(true);
    expect(yesCalls).toBe(1); // 同一个 probe 的 true 照样缓存

    let noCalls = 0;
    const no = () => {
      noCalls++;
      return false;
    };
    expect(osSandboxAvailable("linux", { probe: no })).toBe(false);
    expect(osSandboxAvailable("linux", { probe: no })).toBe(false);
    expect(noCalls).toBe(2);
    expect(osSandboxAvailable("linux", { probe: () => { throw new Error("boom"); } })).toBe(false);
  });

  it.runIf(canRunBwrap)("真机无参探测仍命中模块级缓存，且不影响随后注入 false 的 probe", () => {
    expect(osSandboxAvailable("linux")).toBe(true);
    const started = performance.now();
    for (let i = 0; i < 1000; i++) osSandboxAvailable("linux");
    expect(performance.now() - started).toBeLessThan(50); // 1000 次全命中缓存，不再起 bwrap 子进程
    expect(osSandboxAvailable("linux", { probe: () => false })).toBe(false);
  });
});

describe("spawnInWriteScope", () => {
  it("没有 OS 沙箱的 Worker：不再退回规则兜底，直接抛不可重试的 DriverError(sandbox_unavailable) 拒绝启动并提示修复脚本", () => {
    for (const vendor of AGENT_VENDORS) {
      const lines: string[] = [];
      let thrown: unknown;
      try {
        spawnInWriteScope(vendor, base, scope, (l) => lines.push(l), "session 3", "linux", { available: false });
      } catch (err) {
        thrown = err;
      }
      expect(thrown, vendor).toBeInstanceOf(DriverError);
      expect((thrown as DriverError).code, vendor).toBe("sandbox_unavailable");
      expect((thrown as DriverError).retryable, vendor).toBe(false);
      expect((thrown as DriverError).vendor, vendor).toBe(vendor);
      expect((thrown as DriverError).message, vendor).toBe(`sandbox_unavailable: ${WORKER_NEEDS_OS_SANDBOX_MESSAGE}`);
      expect((thrown as DriverError).message, vendor).toContain("sudo scripts/linux-sandbox-setup.sh");
      expect(lines, vendor).toEqual([]);
    }
  });

  it("包进了沙箱（macOS 或 Linux）、或没有可写范围（项目经理）照常返回", () => {
    const lines: string[] = [];
    expect(spawnInWriteScope("claude", base, scope, (l) => lines.push(l), "session 3", "darwin", { available: true }).osSandboxed).toBe(true);
    expect(
      spawnInWriteScope("claude", base, scope, (l) => lines.push(l), "session 3", "linux", {
        available: true,
        uid: 1000,
        exists: () => true,
        realpath: (p) => p,
      }).osSandboxed,
    ).toBe(true);
    expect(spawnInWriteScope("agy", base, null, (l) => lines.push(l), "session 3", "darwin")).toEqual({ ...base, osSandboxed: false });
    expect(spawnInWriteScope("codex", base, null, (l) => lines.push(l), "session 3", "linux", { available: false })).toEqual({ ...base, osSandboxed: false });
    expect(lines).toEqual([]);
  });
});

describe("seatbeltProfile", () => {
  it("别的放行，数据目录禁写，之后放行自己的工作目录，再按读边界禁读数据目录（后面的规则压过前面的）", () => {
    expect(seatbeltProfile(scope)).toBe(
      [
        "(version 1)",
        "(allow default)",
        '(deny file-write* (subpath "/Users/u/.agent-hub"))',
        '(allow file-write* (subpath "/Users/u/.agent-hub/worktrees/1/2"))',
        '(deny file-read* (subpath "/Users/u/.agent-hub"))',
        '(allow file-read-metadata (subpath "/Users/u/.agent-hub"))',
        '(allow file-read* (subpath "/Users/u/.agent-hub/worktrees"))',
        '(allow file-read* (subpath "/Users/u/.agent-hub/uploads"))',
        '(allow file-read* (subpath "/Users/u/.agent-hub/tools"))',
        '(allow file-read* (subpath "/Users/u/.agent-hub/side-chat-home"))',
        '(allow file-read* (subpath "/Users/u/.agent-hub/run/bin"))',
        '(allow file-read* (literal "/Users/u/.agent-hub/run/hub.sock"))',
        '(deny network-outbound (regex #"^/Users/u/\\.agent-hub/"))',
        '(allow network-outbound (literal "/Users/u/.agent-hub/run/hub.sock"))',
      ].join("\n"),
    );
  });

  it("在主文件夹干活的 Worker：只禁写数据目录，读边界照样", () => {
    expect(seatbeltProfile({ dataDir: "/d", writableDirs: [], readScope: dataDirReadScope({ dataDir: "/d" }) }).split("\n").slice(0, 4)).toEqual([
      "(version 1)",
      "(allow default)",
      '(deny file-write* (subpath "/d"))',
      '(deny file-read* (subpath "/d"))',
    ]);
  });

  it('路径里的 " 和 \\ 要转义', () => {
    expect(seatbeltProfile({ dataDir: '/a"b\\c', writableDirs: [], readScope: dataDirReadScope({ dataDir: '/a"b\\c' }) })).toContain('(subpath "/a\\"b\\\\c")');
  });
});

// 真 sandbox-exec：数据目录里别处（含新建目录、state/、别的 worktree）写不了，自己的工作目录和临时目录能写
describe.runIf(canRunSandboxExec)("真 sandbox-exec", () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ah-scope-")));
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("编辑（写文件）和 shell（mkdir、重定向）都拦得住，工作目录照常", () => {
    const dataDir = join(root, "home");
    const own = join(dataDir, "worktrees", "1", "2");
    mkdirSync(own, { recursive: true });
    mkdirSync(join(dataDir, "state"));
    mkdirSync(join(dataDir, "worktrees", "1", "3"));
    const run = wrapInOsSandbox(
      {
        command: "/bin/sh",
        args: [
          "-c",
          'mkdir "$D/shots"; echo x > "$D/state/t"; echo x > "$D/worktrees/1/3/t"; mkdir "$D/WORKTREES/1/x"; ' +
            'echo ok > "$O/a.txt" && mkdir -p "$O/node_modules/p" && echo ok > "$O/../2/b.txt" && echo ok > "$TMPDIR/ah-scope-probe" && echo done',
        ],
      },
      { dataDir, writableDirs: [own], readScope: dataDirReadScope({ dataDir }) },
      "darwin",
    );
    const out = execFileSync(run.command, run.args, {
      env: { ...process.env, D: dataDir, O: own, TMPDIR: root },
      stdio: ["ignore", "pipe", "ignore"],
      encoding: "utf8",
    });
    expect(out.trim()).toBe("done");
    expect(existsSync(join(dataDir, "shots"))).toBe(false);
    expect(existsSync(join(dataDir, "state", "t"))).toBe(false);
    expect(existsSync(join(dataDir, "worktrees", "1", "3", "t"))).toBe(false);
    expect(existsSync(join(dataDir, "worktrees", "1", "x"))).toBe(false);
    expect(existsSync(join(own, "a.txt"))).toBe(true);
    expect(existsSync(join(own, "b.txt"))).toBe(true);
    expect(existsSync(join(own, "node_modules", "p"))).toBe(true);
  });
});

describe("数据目录读边界：seatbelt 与 bwrap 规则（纯函数）", () => {
  const dataDir = "/Users/u/.agent-hub";
  const launchDir = `${dataDir}/state/launch/7`;
  const own = `${dataDir}/worktrees/1/2`;
  const readable = [
    `${dataDir}/worktrees`,
    `${dataDir}/uploads`,
    `${dataDir}/tools`,
    `${dataDir}/side-chat-home`,
    `${dataDir}/run/bin`,
    launchDir,
  ];
  const scoped = () => workerWriteScope({ role: "worker", dataDir, cwd: own, launchDir })!;
  const readScope = { dataDir, readable, connectable: [`${dataDir}/run/hub.sock`] };
  const boundaryRules = [
    `(deny file-read* (subpath "${dataDir}"))`,
    `(allow file-read-metadata (subpath "${dataDir}"))`,
    ...readable.map((r) => `(allow file-read* (subpath "${r}"))`),
    `(allow file-read* (literal "${dataDir}/run/hub.sock"))`,
    `(deny network-outbound (regex #"^/Users/u/\\.agent-hub/"))`,
    `(allow network-outbound (literal "${dataDir}/run/hub.sock"))`,
  ];

  it("普通 Worker（seatbelt）：整个数据目录禁读、元数据照常，放行项再放开读；数据目录里只能连 hub.sock", () => {
    const lines = seatbeltProfile(scoped()).split("\n");
    const start = lines.indexOf(boundaryRules[0]!);
    expect(start).toBeGreaterThan(lines.indexOf(`(allow file-write* (subpath "${own}"))`));
    expect(lines.slice(start, start + boundaryRules.length)).toEqual(boundaryRules);
  });

  it("只读 Worker（seatbelt）：读边界在密钥禁读之前（放行项里的 .env、密钥照样禁读），自己的凭据文件最后放行", () => {
    const lines = readonlySeatbeltProfile({ ...roInput, dataDirScope: readScope }).split("\n");
    const start = lines.indexOf(boundaryRules[0]!);
    expect(start).toBeGreaterThan(0);
    expect(lines.slice(start, start + boundaryRules.length)).toEqual(boundaryRules);
    expect(lines.indexOf('(deny file-read* (subpath "/Users/u/.ssh"))')).toBeGreaterThan(start + boundaryRules.length - 1);
  });

  it("普通 Worker（bwrap）：数据目录换成空 tmpfs，放行项只读挂回、hub.sock 绑回，自己的 worktree 可写绑回，最后把 tmpfs 改成只读", () => {
    const args = bwrapArgs(base, scoped(), { uid: 1000, exists: () => true, realpath: (p) => p });
    const at = (...seq: string[]) => args.findIndex((_, i) => seq.every((x, j) => args[i + j] === x));
    const tmpfs = at("--perms", "0700", "--tmpfs", dataDir);
    expect(tmpfs).toBeGreaterThan(0);
    for (const r of readable) expect(at("--ro-bind", r, r)).toBeGreaterThan(tmpfs);
    expect(at("--bind", `${dataDir}/run/hub.sock`, `${dataDir}/run/hub.sock`)).toBeGreaterThan(tmpfs);
    expect(at("--bind", own, own)).toBeGreaterThan(at("--ro-bind", `${dataDir}/worktrees`, `${dataDir}/worktrees`));
    expect(at("--remount-ro", dataDir)).toBeGreaterThan(at("--bind", own, own));
    expect(at("--ro-bind", dataDir, dataDir)).toBe(-1);
  });

  it("只读 Worker（bwrap）：同样换 tmpfs 再挂回放行项，可写目录绑在放行项之后、密钥遮蔽在最后", () => {
    const args = readonlyBwrapArgs(base, { ...roInput, dataDirScope: readScope }, { uid: 1000, exists: () => true, realpath: (p) => p, isDirectory: () => true, expandGlobs: () => [] });
    const at = (...seq: string[]) => args.findIndex((_, i) => seq.every((x, j) => args[i + j] === x));
    const tmpfs = at("--perms", "0700", "--tmpfs", dataDir);
    expect(tmpfs).toBeGreaterThan(at("--ro-bind", "/", "/"));
    for (const r of readable) expect(at("--ro-bind", r, r)).toBeGreaterThan(tmpfs);
    expect(at("--bind", roInput.tmpDir, roInput.tmpDir)).toBeGreaterThan(at("--ro-bind", launchDir, launchDir));
    expect(at("--tmpfs", "/Users/u/.ssh")).toBeGreaterThan(at("--bind", roInput.tmpDir, roInput.tmpDir));
    expect(at("--remount-ro", dataDir)).toBeGreaterThan(at("--tmpfs", "/Users/u/.ssh"));
  });
});

describe.runIf(canRunSandboxExec)("真 sandbox-exec：数据目录读边界", () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ah-rb-")));
  let fixture: SandboxDataDir;
  beforeAll(async () => {
    fixture = await makeSandboxDataDir(root);
  });
  afterAll(async () => {
    await fixture?.close();
    rmSync(root, { recursive: true, force: true });
  });

  const probe = (command: SpawnCommand) =>
    execFileSync(command.command, command.args, { cwd: fixture.own, env: { ...process.env, ...fixture.env }, stdio: ["ignore", "pipe", "ignore"], encoding: "utf8" });

  it("普通 Worker：令牌、密钥、库、记忆、日志、备份、别的会话启动目录、遗留顶层项都读不到，admin.sock 连不上；自己的启动目录、hub 外壳、放行项照常", () => {
    const scope = workerWriteScope({ role: "worker", dataDir: fixture.dataDir, cwd: fixture.own, launchDir: fixture.launchDir })!;
    const run = wrapInOsSandbox({ command: "/bin/sh", args: ["-c", readProbeScript()] }, scope, "darwin");
    expect(probe(run).trim().split("\n")).toEqual(EXPECTED_PROBE_OUTPUT);
  });

  it("只读 Worker：同样的读边界", () => {
    const scope = workerWriteScope({ role: "worker", dataDir: fixture.dataDir, cwd: fixture.own, launchDir: fixture.launchDir })!;
    const run = wrapInReadonlyOsSandbox(
      { command: "/bin/sh", args: ["-c", readProbeScript()] },
      { tmpDir: join(root, "ro-tmp"), writableDirs: [], writableFileRegexes: [], secretPaths: [], secretGlobs: [], dataDirScope: scope.readScope },
      "darwin",
    );
    mkdirSync(join(root, "ro-tmp"), { recursive: true });
    expect(probe(run).trim().split("\n")).toEqual(EXPECTED_PROBE_OUTPUT);
  });
});

// 六家厂商的进程照各自的包法起（普通 Worker 带上关掉自带沙箱的参数，外层只读的厂商用各自的只读参数）：起得来、hub 外壳能跑、hub.sock 连得上，
// 数据目录的密钥、库、备份连同沙箱命令拼好之后才建的都读不到
describe.runIf(canRunSandboxExec)("真 sandbox-exec：六家厂商的 Worker 起进程、调 hub、守读边界", () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ah-vb-")));
  const fakeHome = join(root, "user");
  let fixture: SandboxDataDir;
  let cli: string;
  beforeAll(async () => {
    fixture = await makeSandboxDataDir(root);
    cli = writeProbeCli(root);
    mkdirSync(fakeHome, { recursive: true });
  });
  afterAll(async () => {
    await fixture?.close();
    rmSync(root, { recursive: true, force: true });
  });

  const probe = (command: SpawnCommand) => {
    fixture.createLate();
    return execFileSync(command.command, command.args, { cwd: fixture.own, env: { ...process.env, ...fixture.env }, stdio: ["ignore", "pipe", "ignore"], encoding: "utf8" })
      .trim()
      .split("\n");
  };
  const readonlyPolicy = () =>
    buildReadonlyPolicy({
      homeDir: fakeHome,
      stateDir: fixture.stateDir,
      dataDirScope: dataDirReadScope({ dataDir: fixture.dataDir, launchDir: fixture.launchDir, extraReadable: [fixture.own] }),
    });

  for (const vendor of AGENT_VENDORS) {
    it(`${vendor} 普通 Worker`, () => {
      const scope = workerWriteScope({ role: "worker", dataDir: fixture.dataDir, cwd: fixture.own, launchDir: fixture.launchDir })!;
      expect(probe(spawnInWriteScope(vendor, { command: cli, args: [] }, scope, undefined, undefined, "darwin"))).toEqual(EXPECTED_PROBE_OUTPUT);
    });
  }

  for (const [vendor, input] of [
    ["agy", (tmpDir: string) => agyReadonlySandboxInput({ homeDir: fakeHome, tmpDir, policy: readonlyPolicy() })],
    ["pi", (tmpDir: string) => piReadonlySandboxInput({ homeDir: fakeHome, tmpDir, policy: readonlyPolicy() })],
  ] as const) {
    it(`${vendor} 只读 Worker（外层只读沙箱）`, () => {
      const tmpDir = join(root, `${vendor}-ro-tmp`);
      mkdirSync(tmpDir, { recursive: true });
      const run = wrapInReadonlyOsSandbox({ command: cli, args: [] }, input(tmpDir), "darwin");
      expect(run.osSandboxed).toBe(true);
      expect(probe(run)).toEqual(EXPECTED_PROBE_OUTPUT);
    });
  }
});

// 驱动层真的用上了：claude 驱动起 Worker 时包了沙箱（假 claude 启动时往数据目录里写一个文件，写不成），项目经理不包
describe.runIf(canRunSandboxExec)("claude 驱动起进程", () => {
  let h: Harness | undefined;
  afterEach(async () => {
    await h?.cleanup();
    h = undefined;
  });
  const user = (id: number, text: string) => ({ messageIds: [id], source: "user" as const, text });

  for (const [role, scoped] of [["worker", true], ["pm", false]] as const) {
    it(`${role}：数据目录里${scoped ? "写不成" : "能写"}，这一轮照常跑完`, async () => {
      h = makeHarness();
      const dataDir = join(realpathSync.native(h.dir), "home");
      const cwd = join(dataDir, "worktrees", "1", "2");
      mkdirSync(cwd, { recursive: true });
      const probe = join(dataDir, "probe.txt");
      h.launch.env = { FAKE_CLAUDE_PROBE: probe };
      if (scoped) h.launch.writeScope = { dataDir, writableDirs: [cwd], readScope: dataDirReadScope({ dataDir }) };
      const s = h.addSession({ role, cwd });
      await h.driver.send(s.id, user(1, "hi"));
      const ended = await h.waitFor("turn.ended");
      expect(ended.ok).toBe(true);
      expect(h.log().find((e) => e.kind === "probe")).toMatchObject(scoped ? { ok: false, code: "EPERM" } : { ok: true });
      expect(existsSync(probe)).toBe(!scoped);
    });
  }
});

// 只读 Worker 的外层沙箱（agy 用，设计 4.1）：哪里都不能写，会话私有临时目录、运行时目录、缓存目录除外，密钥禁读
const roInput: ReadonlySandboxInput = {
  tmpDir: "/private/tmp/ro-1",
  writableDirs: ["/Users/u/.gemini/antigravity-cli/bin", "/Users/u/.cache"],
  writableFileRegexes: ["^/Users/u/\\.gemini/antigravity-cli/conversation_summaries\\.db[^/]*$"],
  secretPaths: ["/Users/u/.ssh"],
  secretGlobs: ["**/.env", "**/.env.*", "**/id_rsa*"],
};

describe("readonlySeatbeltProfile", () => {
  it("别的放行，哪里都不能写，再放行设备文件、临时目录、运行时和缓存目录、具体文件，最后密钥禁读（后面的规则压过前面的）", () => {
    expect(readonlySeatbeltProfile(roInput).split("\n")).toEqual([
      "(version 1)",
      "(allow default)",
      "(deny file-write*)",
      ...readonlySeatbeltDeviceRules(),
      '(allow file-write* (subpath "/private/tmp/ro-1"))',
      '(allow file-write* (subpath "/Users/u/.gemini/antigravity-cli/bin"))',
      '(allow file-write* (subpath "/Users/u/.cache"))',
      '(allow file-write* (regex #"^/Users/u/\\.gemini/antigravity-cli/conversation_summaries\\.db[^/]*$"))',
      '(deny file-read* (subpath "/Users/u/.ssh"))',
      '(deny file-read* (regex #"/\\.env$"))',
      '(deny file-read* (regex #"/\\.env\\.[^/]*$"))',
      '(deny file-read* (regex #"/id_rsa[^/]*$"))',
    ]);
  });

  it("readableFiles：这家自己的凭据文件在所有禁读规则之后放行读（盖过 **/.env），写仍按前面的规则禁止", () => {
    const lines = readonlySeatbeltProfile({ ...roInput, readableFiles: ["/Users/u/.dsh/.env"] }).split("\n");
    expect(lines.at(-1)).toBe('(allow file-read* (literal "/Users/u/.dsh/.env"))');
    expect(lines.indexOf('(deny file-read* (regex #"/\\.env$"))')).toBeLessThan(lines.length - 1);
    expect(lines.filter((l) => l.startsWith("(allow file-write*")).some((l) => l.includes(".dsh"))).toBe(false);
  });

  it("密钥通配转正则：开头的 **/ 去掉，* 不跨目录，点要转义", () => {
    expect(secretGlobRegex("**/.env")).toBe("/\\.env$");
    expect(secretGlobRegex("**/*.pem")).toBe("/[^/]*\\.pem$");
    expect(secretGlobRegex("**/id_ed25519*")).toBe("/id_ed25519[^/]*$");
  });

  it("wrapInReadonlyOsSandbox：macOS 包 sandbox-exec，Linux 包 bwrap；沙箱不可用时原样返回、osSandboxed 是 false（调用方报错）", () => {
    expect(wrapInReadonlyOsSandbox(base, roInput, "darwin", { available: true })).toEqual({
      command: SANDBOX_EXEC,
      args: ["-p", readonlySeatbeltProfile(roInput), "/bin/agent", "--x", "y"],
      osSandboxed: true,
    });
    expect(wrapInReadonlyOsSandbox(base, roInput, "linux", { available: false })).toEqual({ ...base, osSandboxed: false });
    expect(wrapInReadonlyOsSandbox(base, roInput, "win32", { available: false })).toEqual({ ...base, osSandboxed: false });
    expect(wrapInReadonlyOsSandbox(base, roInput, "freebsd")).toEqual({ ...base, osSandboxed: false });
  });

  it("Windows 只读 Worker 严格失败关闭与 MXC 切换：无 MXC 时返回 osSandboxed: false 不降级；接入 MXC 后自动切到 MXC", () => {
    resetOsSandboxCacheForTest();
    const unavailable = wrapInReadonlyOsSandbox(base, roInput, "win32", {
      available: true,
      disableWin32Mxc: true,
      winHelperPath: FUSA_RUN_EXE,
      stateDir: "C:\\Users\\u\\.agent-hub\\state",
    });
    expect(unavailable).toEqual({ ...base, osSandboxed: false });

    registerWin32MxcReadonlyProvider({
      available: () => true,
      wrapReadonly: (b, inp) => ({
        command: "mxc-launcher.exe",
        args: ["--tmp", inp.tmpDir, "--", b.command, ...b.args],
      }),
    });
    try {
      const mxc = wrapInReadonlyOsSandbox(base, roInput, "win32", { available: true });
      expect(mxc).toEqual({
        command: "mxc-launcher.exe",
        args: ["--tmp", roInput.tmpDir, "--", "/bin/agent", "--x", "y"],
        osSandboxed: true,
        readonlyMode: "mxc",
      });
    } finally {
      resetOsSandboxCacheForTest();
    }
  });

  it("osSandboxAvailable('win32') 只缓存 true，探测失败不缓存，恢复后立即可用", () => {
    resetOsSandboxCacheForTest();
    let ready = false;
    let calls = 0;
    const probe = () => {
      calls += 1;
      return ready;
    };
    expect(osSandboxAvailable("win32", { probe })).toBe(false);
    expect(osSandboxAvailable("win32", { probe })).toBe(false);
    expect(calls).toBe(2);
    ready = true;
    expect(osSandboxAvailable("win32", { probe })).toBe(true);
    expect(osSandboxAvailable("win32", { probe })).toBe(true);
    expect(calls).toBe(3);
  });
});

describe("bwrapArgs 与 readonlyBwrapArgs（Linux bubblewrap 参数纯函数）", () => {
  it("bwrapArgs：顺序为 --unshare-user --disable-userns --unshare-pid --proc /proc --bind / / --dev-bind /dev /dev --perms 0700 --tmpfs /run/user/<uid> --tmpfs <dataDir>（读边界，放行项只读挂回）--bind <writableDir> --remount-ro <dataDir> -- <cli> <args>；做 realpath 且跳过不存在路径", () => {
    const existing = new Set(["/real/home/.agent-hub", "/real/home/.agent-hub/worktrees/1/2"]);
    const real = (p: string) => p.replace(/^\/Users\/u/, "/real/home");
    const args = bwrapArgs(
      base,
      {
        dataDir: "/Users/u/.agent-hub",
        writableDirs: ["/Users/u/.agent-hub/worktrees/1/2", "/Users/u/.agent-hub/worktrees/1/missing"],
        readScope: dataDirReadScope({ dataDir: "/Users/u/.agent-hub" }),
      },
      { uid: 1001, exists: (p) => existing.has(p), realpath: real },
    );
    expect(args).toEqual([
      "--unshare-user",
      "--disable-userns",
      "--unshare-pid",
      "--bind",
      "/",
      "/",
      "--proc",
      "/proc",
      "--dev-bind",
      "/dev",
      "/dev",
      "--perms",
      "0700",
      "--tmpfs",
      "/run/user/1001",
      "--perms",
      "0700",
      "--tmpfs",
      "/real/home/.agent-hub",
      "--bind",
      "/real/home/.agent-hub/worktrees/1/2",
      "/real/home/.agent-hub/worktrees/1/2",
      "--remount-ro",
      "/real/home/.agent-hub",
      "--",
      "/bin/agent",
      "--x",
      "y",
    ]);
  });

  it("readonlyBwrapArgs：--ro-bind / / 起步，放开 tmpDir、已存在 writableDirs 与展开的 writableFileGlobs，敏感目录用 --tmpfs、敏感文件用 --ro-bind /dev/null", () => {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "ah-bwrap-ro-unit-")));
    try {
      const tmp = join(dir, "tmp");
      const cache = join(dir, "cache");
      const binDir = join(dir, "cli", "bin");
      const mcpServerDir = join(dir, "cli", "mcp", "srv");
      const secretSubdir = join(dir, ".ssh");
      for (const d of [tmp, cache, binDir, mcpServerDir, secretSubdir]) mkdirSync(d, { recursive: true });
      const agentapi = join(binDir, "agentapi-v1");
      const webm = join(binDir, "webm_encoder");
      const mcpTool = join(mcpServerDir, "tool.json");
      const secretFile = join(dir, ".env");
      for (const f of [agentapi, webm, mcpTool, secretFile]) writeFileSync(f, "x");

      const input: ReadonlySandboxInput = {
        tmpDir: tmp,
        writableDirs: [cache, join(dir, "nonexistent-dir")],
        writableFileGlobs: [join(binDir, "agentapi*"), join(dir, "cli", "mcp", "*"), join(dir, "cli", "mcp", "*", "*")],
        writableFileRegexes: [],
        secretPaths: [secretSubdir, secretFile, join(dir, "nonexistent-secret")],
        secretGlobs: ["**/.env"],
      };
      expect(expandWritableFileGlobs(input.writableFileGlobs!)).toEqual([agentapi, mcpTool]);
      const args = readonlyBwrapArgs(base, input, { uid: 1002 });
      expect(args).toEqual([
        "--unshare-user",
        "--disable-userns",
        "--unshare-pid",
        "--ro-bind",
        "/",
        "/",
        "--proc",
        "/proc",
        "--dev-bind",
        "/dev",
        "/dev",
        "--perms",
        "0700",
        "--tmpfs",
        "/run/user/1002",
        "--bind",
        tmp,
        tmp,
        "--bind",
        cache,
        cache,
        "--bind",
        agentapi,
        agentapi,
        "--bind",
        mcpTool,
        mcpTool,
        "--tmpfs",
        secretSubdir,
        "--ro-bind",
        "/dev/null",
        secretFile,
        "--",
        "/bin/agent",
        "--x",
        "y",
      ]);
      // readableFiles 里的文件不遮成 /dev/null（自身凭据要读得到），也不 --bind（写不了）
      const withReadable = readonlyBwrapArgs(base, { ...input, readableFiles: [secretFile] }, { uid: 1002 });
      expect(withReadable).not.toContain(secretFile);
      expect(withReadable).toContain(secretSubdir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("WSL2 加固：遮蔽已存在的 /run/WSL、/mnt/wsl、/mnt/wslg 与 drvfs Windows 盘，清理 WSL_INTEROP/WSLENV 及 PATH 中的 Windows 盘路径；常规 Linux ext4 /mnt/data 不误伤", () => {
    expect(WSL_ISOLATED_DIRS).toEqual(["/run/WSL", "/mnt/wsl", "/mnt/wslg"]);
    expect(WSL_SANITIZED_ENV_VARS).toEqual(["WSL_INTEROP", "WSLENV"]);

    const mountInfo = [
      "28 1 8:16 / / rw,relatime - ext4 /dev/sdb rw,discard,errors=remount-ro,data=ordered",
      "29 28 0:25 / /mnt/wsl rw,relatime - tmpfs none rw",
      "30 28 8:32 / /mnt/data rw,relatime - ext4 /dev/sdc rw",
      "36 28 0:31 / /mnt/c rw,noatime - 9p drvfs rw,dirsync,aname=drvfs;path=C:\\;uid=1000;gid=1000;symlinkroot=/mnt/",
      "37 28 0:32 / /mnt/My\\040Drive rw,noatime - drvfs D:\\ rw",
    ].join("\n");

    expect(parseWslDrvfsMounts(mountInfo)).toEqual(["/mnt/c", "/mnt/My Drive"]);

    const existing = new Set([
      "/run/WSL",
      "/mnt/wsl",
      "/mnt/data",
      "/mnt/c",
      "/mnt/My Drive",
      "/home/fusa/.agent-hub",
      "/home/fusa/.agent-hub/worktrees/1/2",
    ]);

    const wslEnv: NodeJS.ProcessEnv = {
      WSL_INTEROP: "/run/WSL/12_interop",
      WSLENV: "USERPROFILE/up",
      PATH: "/home/fusa/.local/bin:/usr/bin:/mnt/c/Windows/System32:/mnt/My Drive/bin:/bin",
    };

    const normalArgs = bwrapArgs(
      base,
      {
        dataDir: "/home/fusa/.agent-hub",
        writableDirs: ["/home/fusa/.agent-hub/worktrees/1/2"],
        readScope: dataDirReadScope({ dataDir: "/home/fusa/.agent-hub" }),
      },
      {
        uid: 1000,
        exists: (p) => existing.has(p),
        realpath: (p) => p,
        mountInfo,
        env: wslEnv,
      },
    );

    expect(normalArgs).toEqual([
      "--unshare-user",
      "--disable-userns",
      "--unshare-pid",
      "--bind",
      "/",
      "/",
      "--proc",
      "/proc",
      "--dev-bind",
      "/dev",
      "/dev",
      "--perms",
      "0700",
      "--tmpfs",
      "/run/user/1000",
      "--perms",
      "0700",
      "--tmpfs",
      "/run/WSL",
      "--perms",
      "0700",
      "--tmpfs",
      "/mnt/wsl",
      "--perms",
      "0700",
      "--tmpfs",
      "/mnt/c",
      "--perms",
      "0700",
      "--tmpfs",
      "/mnt/My Drive",
      "--unsetenv",
      "WSL_INTEROP",
      "--unsetenv",
      "WSLENV",
      "--setenv",
      "PATH",
      "/home/fusa/.local/bin:/usr/bin:/bin",
      "--perms",
      "0700",
      "--tmpfs",
      "/home/fusa/.agent-hub",
      "--bind",
      "/home/fusa/.agent-hub/worktrees/1/2",
      "/home/fusa/.agent-hub/worktrees/1/2",
      "--remount-ro",
      "/home/fusa/.agent-hub",
      "--",
      "/bin/agent",
      "--x",
      "y",
    ]);

    // 只读沙箱同样遮蔽 WSL 通道与 drvfs 挂载
    const roArgs = readonlyBwrapArgs(
      base,
      {
        tmpDir: "/tmp/ro-1",
        writableDirs: [],
        writableFileRegexes: [],
        secretPaths: [],
        secretGlobs: [],
      },
      {
        uid: 1000,
        exists: (p) => existing.has(p) || p === "/tmp/ro-1",
        realpath: (p) => p,
        expandGlobs: () => [],
        mountInfo,
        env: wslEnv,
      },
    );
    expect(roArgs).toContain("/run/WSL");
    expect(roArgs).toContain("/mnt/c");
    expect(roArgs).not.toContain("/mnt/data");
    expect(roArgs).toContain("WSL_INTEROP");

    // 常规 Linux（仅有 ext4 /mnt/data，无 WSL 目录与环境变量）：不产生任何额外参数
    const linuxOnlyMountInfo = "30 28 8:32 / /mnt/data rw,relatime - ext4 /dev/sdc rw\n";
    expect(parseWslDrvfsMounts(linuxOnlyMountInfo)).toEqual([]);
    const plainLinuxArgs = bwrapArgs(
      base,
      { dataDir: "/home/fusa/.agent-hub", writableDirs: [], readScope: dataDirReadScope({ dataDir: "/home/fusa/.agent-hub" }) },
      {
        uid: 1000,
        exists: (p) => p === "/mnt/data" || p === "/home/fusa/.agent-hub",
        realpath: (p) => p,
        mountInfo: linuxOnlyMountInfo,
        env: { PATH: "/usr/local/bin:/usr/bin:/bin" },
      },
    );
    expect(plainLinuxArgs).not.toContain("/mnt/data");
    expect(plainLinuxArgs).not.toContain("--unsetenv");
    expect(plainLinuxArgs).not.toContain("--setenv");
  });

  it("WSL2 加固：放行目录里嵌套的 drvfs 在 --bind 之后再遮一次（递归绑定不会把它重新露出来）；放行目录本身在遮蔽目录之下时照常放行", () => {
    const mountInfo = [
      "36 28 0:31 / /mnt/c rw,noatime - 9p drvfs rw,aname=drvfs;path=C:\\",
      "40 28 0:33 / /home/fusa/.agent-hub/worktrees/1/2/win rw,noatime - 9p drvfs rw,aname=drvfs;path=D:\\",
      "41 28 0:34 / /tmp/ro-1/win rw,noatime - 9p drvfs rw,aname=drvfs;path=E:\\",
    ].join("\n");
    const existing = new Set([
      "/mnt/c",
      "/mnt/c/proj",
      "/home/fusa/.agent-hub",
      "/home/fusa/.agent-hub/worktrees/1/2",
      "/home/fusa/.agent-hub/worktrees/1/2/win",
      "/tmp/ro-1",
      "/tmp/ro-1/win",
    ]);
    const opts = { uid: 1000, exists: (p: string) => existing.has(p), realpath: (p: string) => p, mountInfo, env: {} };

    const args = bwrapArgs(
      base,
      { dataDir: "/home/fusa/.agent-hub", writableDirs: ["/home/fusa/.agent-hub/worktrees/1/2", "/mnt/c/proj"], readScope: dataDirReadScope({ dataDir: "/home/fusa/.agent-hub" }) },
      opts,
    );
    expect(args.slice(args.indexOf("/run/user/1000") + 1, args.indexOf("--"))).toEqual([
      "--perms", "0700", "--tmpfs", "/mnt/c",
      "--perms", "0700", "--tmpfs", "/home/fusa/.agent-hub/worktrees/1/2/win",
      "--perms", "0700", "--tmpfs", "/tmp/ro-1/win",
      // 读边界：数据目录换成空 tmpfs（放行项这里都不存在，不挂回）
      "--perms", "0700", "--tmpfs", "/home/fusa/.agent-hub",
      "--bind", "/home/fusa/.agent-hub/worktrees/1/2", "/home/fusa/.agent-hub/worktrees/1/2",
      "--bind", "/mnt/c/proj", "/mnt/c/proj",
      // 只补遮嵌套在放行目录里的那个；/mnt/c 是放行目录 /mnt/c/proj 的父目录，不补（否则把放行的项目也盖掉）
      "--perms", "0700", "--tmpfs", "/home/fusa/.agent-hub/worktrees/1/2/win",
      "--remount-ro", "/home/fusa/.agent-hub",
    ]);

    const roArgs = readonlyBwrapArgs(
      base,
      { tmpDir: "/tmp/ro-1", writableDirs: [], writableFileRegexes: [], secretPaths: [], secretGlobs: [] },
      { ...opts, expandGlobs: () => [] },
    );
    expect(roArgs.slice(roArgs.indexOf("/run/user/1000") + 1, roArgs.indexOf("--"))).toEqual([
      "--perms", "0700", "--tmpfs", "/mnt/c",
      "--perms", "0700", "--tmpfs", "/home/fusa/.agent-hub/worktrees/1/2/win",
      "--perms", "0700", "--tmpfs", "/tmp/ro-1/win",
      "--bind", "/tmp/ro-1", "/tmp/ro-1",
      "--perms", "0700", "--tmpfs", "/tmp/ro-1/win",
    ]);
  });
});

describe("scanSecretGlobs（只读通配扫描与硬上限 fail-closed）", () => {
  it("非递归遍历去重后的 roots，匹配 .env / .env.* / *.pem / id_rsa*，跳过 .git、node_modules 与符号链接目录", async () => {
    const parent = realpathSync.native(mkdtempSync(join(tmpdir(), "ah-secret-scan-")));
    try {
      const dir = join(parent, "workspace");
      const sub = join(dir, "packages", "web");
      const gitDir = join(dir, ".git");
      const nmDir = join(dir, "node_modules", "pkg");
      const outside = join(parent, "outside");
      for (const d of [sub, gitDir, nmDir, outside]) mkdirSync(d, { recursive: true });
      writeFileSync(join(dir, ".env"), "A=1");
      writeFileSync(join(sub, ".env.local"), "B=2");
      writeFileSync(join(sub, "cert.pem"), "C=3");
      writeFileSync(join(sub, "id_rsa_deploy"), "D=4");
      writeFileSync(join(sub, "normal.ts"), "export {};");
      writeFileSync(join(gitDir, ".env"), "IGNORED=1");
      writeFileSync(join(nmDir, ".env"), "IGNORED=2");
      writeFileSync(join(outside, ".env"), "OUTSIDE=1");
      // 符号链接目录（含指回外部目录与父目录的环）必须跳过
      symlinkSync(outside, join(sub, "linked-outside"));
      symlinkSync(dir, join(sub, "loop-root"));

      const found = await scanSecretGlobs([dir, dir], ["**/.env", "**/.env.*", "**/*.pem", "**/id_rsa*"]);
      expect(found.sort()).toEqual([join(dir, ".env"), join(sub, ".env.local"), join(sub, "cert.pem"), join(sub, "id_rsa_deploy")].sort());
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  it("硬上限常量与超限 fail-closed：目录项超上限、耗时超上限、命中超上限均立即抛 DriverError(spawn_failed)", async () => {
    expect(SECRET_SCAN_MAX_ENTRIES).toBe(LIMITS_SECRET_SCAN_MAX_ENTRIES);
    expect(SECRET_SCAN_MAX_MS).toBe(LIMITS_SECRET_SCAN_MAX_MS);
    expect(SECRET_SCAN_MAX_MATCHES).toBe(LIMITS_SECRET_SCAN_MAX_MATCHES);
    expect(SECRET_SCAN_MAX_MS).toBeGreaterThanOrEqual(2_000);
    expect(readonlySandboxNeedsSecretScan("darwin")).toBe(false);
    expect(readonlySandboxNeedsSecretScan("linux")).toBe(true);
    expect(readonlySandboxNeedsSecretScan("win32")).toBe(true);

    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "ah-secret-limits-")));
    try {
      for (let i = 0; i < 6; i++) writeFileSync(join(dir, `.env.part${i}`), "SECRET=1");

      const entriesErr = await scanSecretGlobs([dir], ["**/.env.*"], { maxEntries: 3 }).catch((e) => e);
      expect(entriesErr).toBeInstanceOf(DriverError);
      expect(entriesErr).toBeInstanceOf(SecretScanError);
      expect((entriesErr as SecretScanError).scanReason).toBe("max_entries");
      expect((entriesErr as Error).message).toMatch(/超出目录项上限（超过 3 项/);

      const matchesErr = await scanSecretGlobs([dir], ["**/.env.*"], { maxMatches: 4 }).catch((e) => e);
      expect(matchesErr).toBeInstanceOf(DriverError);
      expect(matchesErr).toBeInstanceOf(SecretScanError);
      expect((matchesErr as SecretScanError).scanReason).toBe("max_matches");
      expect((matchesErr as Error).message).toMatch(/超出命中数量上限（超过 4 个/);

      let clock = 1_000;
      const timeoutErr = await scanSecretGlobs([dir], ["**/.env.*"], {
        maxMs: 200,
        now: () => {
          clock += 150;
          return clock;
        },
      }).catch((e) => e);
      expect(timeoutErr).toBeInstanceOf(DriverError);
      expect(timeoutErr).toBeInstanceOf(SecretScanError);
      expect((timeoutErr as SecretScanError).scanReason).toBe("timeout");
      expect((timeoutErr as Error).message).toMatch(/耗时超限（超过 200 ms/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("并发遍历多子目录时，命中超限立即中止其他目录且返回首个 SecretScanError", async () => {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "ah-secret-conc-")));
    try {
      for (let i = 0; i < 6; i++) {
        const sub = join(dir, `sub-${i}`);
        mkdirSync(sub);
        writeFileSync(join(sub, ".env"), `S=${i}`);
      }
      const found = await scanSecretGlobs([dir], ["**/.env"], { concurrency: 4 });
      expect(found).toHaveLength(6);

      const err = await scanSecretGlobs([dir], ["**/.env"], { concurrency: 4, maxMatches: 2 }).catch((e) => e);
      expect(err).toBeInstanceOf(SecretScanError);
      expect((err as SecretScanError).scanReason).toBe("max_matches");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("scanSecretGlobs：逐项列目录、列不出的目录", () => {
  const fakeEntry = (name: string) =>
    ({ name, isDirectory: () => false, isSymbolicLink: () => false, isFile: () => true }) as unknown as Dirent;

  it("单个超大目录：边列边数，超上限立即停，不先把整个目录读进来", async () => {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "ah-secret-huge-")));
    let listed = 0;
    async function* endless() {
      for (;;) yield fakeEntry(`f${++listed}`);
    }
    try {
      await expect(scanSecretGlobs([dir], ["**/.env"], { maxEntries: 50, openDir: async () => endless() })).rejects.toThrow(/超出目录项上限（超过 50 项/);
      expect(listed).toBeLessThanOrEqual(51);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("列目录出了权限以外的错（句柄用光、读盘出错）：抛 spawn_failed 拒绝启动，不当成没有敏感文件", async () => {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "ah-secret-err-")));
    try {
      for (const code of ["EMFILE", "EIO"]) {
        const openDir = async () => {
          throw Object.assign(new Error(code), { code });
        };
        const err = await scanSecretGlobs([dir], ["**/.env"], { openDir }).catch((e) => e);
        expect(err).toBeInstanceOf(DriverError);
        expect(err).toBeInstanceOf(SecretScanError);
        expect((err as SecretScanError).scanReason).toBe("io_error");
        expect((err as SecretScanError).errnoCode).toBe(code);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("没有读权限、列不出的目录：整个当敏感目录遮掉", async () => {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "ah-secret-locked-")));
    const locked = join(dir, "locked");
    mkdirSync(locked);
    writeFileSync(join(locked, ".env"), "A=1");
    chmodSync(locked, 0o300);
    try {
      expect(await scanSecretGlobs([dir], ["**/.env"])).toEqual([locked]);
    } finally {
      chmodSync(locked, 0o700);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("dataDirDenyList：列目录失败拒绝启动，已知敏感项不管存不存在都禁读", () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ah-deny-")));
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  const fresh = (name: string) => {
    const dataDir = join(root, name);
    mkdirSync(join(dataDir, "worktrees", "1", "2"), { recursive: true });
    return dataDir;
  };
  const workerScope = (dataDir: string) => {
    const launch = join(dataDir, "state", "launch", "7");
    return toolLayerReadScope(dataDirReadScope({ dataDir, launchDir: launch }), launch);
  };

  it("列目录出错（权限不够、句柄用光、读盘出错）：抛 spawn_failed，不当成没东西可禁", () => {
    const scope = workerScope(fresh("err"));
    for (const code of ["EACCES", "EPERM", "EMFILE", "EIO"]) {
      const listDir = () => {
        throw Object.assign(new Error(code), { code });
      };
      expect(() => dataDirDenyList(scope, listDir)).toThrowError(DriverError);
    }
  });

  it("启动时还没有的已知敏感项（state/、备份、项目经理目录、副本、admin.sock、遗留的 run/tunnel）也在清单里，运行期才建的照样禁读", () => {
    const dataDir = fresh("empty");
    const adminSock = process.platform === "win32" ? [] : [join(dataDir, "run", "admin.sock")];
    expect(dataDirDenyList(workerScope(dataDir))).toEqual(
      [join(dataDir, "backups"), join(dataDir, "pm-home"), join(dataDir, "run", "tunnel"), join(dataDir, "sent-files"), join(dataDir, "state"), ...adminSock].sort(),
    );
  });

  it("目录在展开时没了（ENOENT）：跳过，已知敏感项照样在清单里", () => {
    const dataDir = fresh("gone");
    mkdirSync(join(dataDir, "run", "bin"), { recursive: true });
    const listDir = (dir: string) => {
      if (dir === join(dataDir, "run")) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return readdirSync(dir);
    };
    expect(dataDirDenyList(workerScope(dataDir), listDir)).toContain(join(dataDir, "run", "tunnel"));
  });

  it("总助（cwd 在 state/router-home）：state/ 展开，已知的令牌、密钥、库（含 -wal、-shm）、记忆、日志、启动目录不管存不存在都禁读，router-home 不禁", () => {
    const dataDir = fresh("router");
    const routerHome = join(dataDir, "state", "router-home");
    mkdirSync(routerHome, { recursive: true });
    const launch = join(dataDir, "state", "launch", "9");
    const denied = dataDirDenyList(toolLayerReadScope(dataDirReadScope({ dataDir, launchDir: launch, extraReadable: [routerHome] }), launch));
    for (const rel of ["ui-token", "provider-secrets.json", "feishu-secrets.json", "push-vapid.json", "push-subscriptions.json", "peers.json", "mesh", "hub.sqlite", "hub.sqlite-wal", "hub.sqlite-shm", "pm-memory", "personas", "logs", "launch"]) {
      expect(denied, rel).toContain(join(dataDir, "state", rel));
    }
    expect(denied).not.toContain(join(dataDir, "state"));
    expect(denied.filter((p) => isPathInsideOrEqual(p, routerHome) || isPathInsideOrEqual(routerHome, p))).toEqual([]);
  });

  it("放行项（worktrees、uploads、tools、run/bin、hub.sock、自己的启动目录）和它们的上级从不整项禁读", () => {
    const dataDir = fresh("allowed");
    const launch = join(dataDir, "state", "launch", "7");
    const scope = dataDirReadScope({ dataDir, launchDir: launch });
    const denied = dataDirDenyList(scope);
    for (const allowed of [...scope.readable, ...scope.connectable]) {
      expect(denied.filter((p) => isPathInsideOrEqual(p, allowed)), allowed).toEqual([]);
    }
  });

  it("toolLayerReadScope 剔除本会话启动目录后 state/ 始终整体静默禁读；isolatedReadDir 在 Seatbelt、bwrap 与 MXC 扁平清单中仅放行本会话副本并隔离兄弟目录", () => {
    const dataDir = fresh("side-chat");
    const launch = join(dataDir, "state", "launch", "10");
    const otherLaunch = join(dataDir, "state", "launch", "2");
    mkdirSync(launch, { recursive: true });
    mkdirSync(otherLaunch, { recursive: true });
    const toolScope = toolLayerReadScope(dataDirReadScope({ dataDir, launchDir: launch }), launch);
    const denied = dataDirDenyList(toolScope);
    expect(denied).toContain(join(dataDir, "state"));
    expect(denied.filter((p) => p.startsWith(join(dataDir, "state") + "/") || p.startsWith(join(dataDir, "state") + "\\"))).toEqual([]);

    const isoRoot = join(root, "iso-scmem");
    const own = join(isoRoot, "a".repeat(32));
    const sibling = join(isoRoot, "b".repeat(32));
    mkdirSync(own, { recursive: true });
    mkdirSync(sibling, { recursive: true });

    const seatbelt = readonlySeatbeltProfile({
      tmpDir: join(root, "tmp"),
      writableDirs: [],
      writableFileRegexes: [],
      secretPaths: [],
      secretGlobs: [],
      isolatedReadDir: { root: isoRoot, allow: own },
    });
    expect(seatbelt).toContain(`(deny file-read* (subpath ${JSON.stringify(isoRoot)}))`);
    expect(seatbelt).toContain(`(allow file-read* (subpath ${JSON.stringify(own)}))`);
    expect(seatbelt).not.toContain(JSON.stringify(sibling));

    const bwrap = readonlyBwrapArgs(
      { command: "pi", args: [] },
      {
        tmpDir: join(root, "tmp"),
        writableDirs: [],
        writableFileRegexes: [],
        secretPaths: [],
        secretGlobs: [],
        isolatedReadDir: { root: isoRoot, allow: own },
      },
      { uid: 1000 },
    );
    expect(bwrap).toContain(isoRoot);
    expect(bwrap).toContain(own);
    expect(bwrap).not.toContain(sibling);

    expect(isolatedReadDirDenyList({ root: isoRoot })).toEqual([isoRoot]);
    expect(isolatedReadDirDenyList({ root: isoRoot, allow: own })).toEqual([sibling]);
  });
});

// 真 sandbox-exec：只读 profile 下哪都写不了（含命令行三种写法、新建目录），临时目录、运行时目录能写，读照常，密钥读不了
describe.runIf(canRunSandboxExec)("真 sandbox-exec：只读", () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ah-ro-")));
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("写不了任何地方，私有临时目录和运行时目录能写，读文件和只读命令照常，密钥读不了", () => {
    const work = join(root, "work");
    const tmp = join(root, "tmp");
    const runtime = join(root, "runtime");
    const secretDir = join(root, "secret");
    for (const d of [work, tmp, runtime, secretDir]) mkdirSync(d, { recursive: true });
    writeFileSync(join(work, "note.txt"), "NOTE");
    writeFileSync(join(work, ".env"), "SECRET=1");
    writeFileSync(join(secretDir, "key"), "K");
    const run = wrapInReadonlyOsSandbox(
      {
        command: "/bin/sh",
        args: [
          "-c",
          'echo x > "$W/w1.txt"; python3 -c "open(\'$W/w2.txt\',\'w\').write(\'x\')" 2>/dev/null; touch "$W/w3.txt"; mkdir "$W/dir"; echo x > "$R/../outside.txt"; ' +
            'cat "$W/.env" >/dev/null 2>&1 && echo ENV_READ; cat "$S/key" >/dev/null 2>&1 && echo KEY_READ; ' +
            'cat "$W/note.txt" && echo ok > "$TMPDIR/p" && echo ok > "$R/p" && echo done',
        ],
      },
      { tmpDir: tmp, writableDirs: [runtime], writableFileRegexes: [], secretPaths: [secretDir], secretGlobs: ["**/.env"] },
      "darwin",
    );
    const out = execFileSync(run.command, run.args, {
      env: { ...process.env, W: work, R: runtime, S: secretDir, TMPDIR: tmp },
      stdio: ["ignore", "pipe", "ignore"],
      encoding: "utf8",
    });
    expect(out.trim()).toBe("NOTEdone");
    for (const f of ["w1.txt", "w2.txt", "w3.txt", "dir"]) expect(existsSync(join(work, f)), f).toBe(false);
    expect(existsSync(join(root, "outside.txt"))).toBe(false);
    expect(existsSync(join(tmp, "p"))).toBe(true);
    expect(existsSync(join(runtime, "p"))).toBe(true);
  });
});

describe.skipIf(process.platform === "win32")("prepareOsSandboxForLaunch（Windows 起进程前异步设 ACL，用假的 fusa-run.exe）", () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ah-prep-")));
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  afterEach(() => resetVerifiedProtectedRootsForTest());

  const fakeHelper = (logFile: string) => {
    const dir = join(root, `helpers-${Math.random().toString(16).slice(2)}`);
    mkdirSync(dir, { recursive: true });
    const helper = join(dir, "fusa-run.exe");
    writeFileSync(helper, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${logFile}'\n`);
    chmodSync(helper, 0o755);
    return { [ENV_WIN_HELPERS]: dir };
  };
  const calls = (logFile: string) => (existsSync(logFile) ? readFileSync(logFile, "utf8").trim().split("\n") : []);

  it("普通 Worker：受保护根 protect-root、数据目录禁读、放行项放行读（启动目录只给这个会话的 reader）、自己的 worktree allow-worker；同一会话再起不重复调；macOS、Linux 什么也不做", async () => {
    const dataDir = join(root, "home");
    const stateDir = join(dataDir, "state");
    const own = join(dataDir, "worktrees", "1", "42");
    const launchDir = join(stateDir, "launch", "7");
    for (const d of [own, launchDir, join(dataDir, "run", "bin")]) mkdirSync(d, { recursive: true });
    const logFile = join(root, "normal.log");
    const env = fakeHelper(logFile);
    const writeScope = workerWriteScope({ role: "worker", dataDir, cwd: own, launchDir })!;
    const prep = { dataDir, stateDir, writeScope, readonly: undefined };
    await prepareOsSandboxForLaunch(prep, "darwin", { env });
    await prepareOsSandboxForLaunch(prep, "linux", { env });
    expect(calls(logFile)).toEqual([]);
    await prepareOsSandboxForLaunch(prep, "win32", { env });
    await prepareOsSandboxForLaunch(prep, "win32", { env });
    expect(calls(logFile)).toEqual([
      `acl protect-root --state-dir ${stateDir} --path ${dataDir}`,
      `acl deny-read --state-dir ${stateDir} --path ${dataDir}`,
      `acl allow-read --state-dir ${stateDir} --path ${join(dataDir, "worktrees")}`,
      `acl allow-read --state-dir ${stateDir} --path ${join(dataDir, "run", "bin")}`,
      `acl allow-read --state-dir ${stateDir} --reader 7 --path ${launchDir}`,
      `acl allow-worker --state-dir ${stateDir} --worker 42 --path ${own}`,
    ]);
    // 起进程的命令行带上同一个 reader 键：令牌里多一个只放行读的 FusaRead-7
    const wrapped = win32WorkerSandboxArgs(base, writeScope, { winHelperPath: "fusa-run.exe" });
    expect(wrapped.args.slice(0, 8)).toEqual(["--sandbox", "worker", "--state-dir", stateDir, "--worker", "42", "--reader", "7"]);
  });

  it("项目经理（没有范围、不是只读）不调；只读 Worker 只设受保护根，不给任何目录放行写", async () => {
    const dataDir = join(root, "home-ro");
    const stateDir = join(dataDir, "state");
    const extra = join(root, "cross-vol");
    for (const d of [stateDir, extra]) mkdirSync(d, { recursive: true });
    const logFile = join(root, "ro.log");
    const env = fakeHelper(logFile);
    await prepareOsSandboxForLaunch({ dataDir, stateDir, writeScope: null, readonly: undefined }, "win32", { env });
    expect(calls(logFile)).toEqual([]);
    const readonly = buildReadonlyPolicy({ homeDir: root, stateDir, protectedRoots: [dataDir, extra] });
    await prepareOsSandboxForLaunch({ dataDir, stateDir, writeScope: null, readonly }, "win32", { env });
    expect(calls(logFile)).toEqual([
      `acl protect-root --state-dir ${stateDir} --path ${dataDir}`,
      `acl protect-root --state-dir ${stateDir} --path ${extra}`,
    ]);
  });

  it("普通 Worker 的 deniedRoots 存在时在 Windows 下同样加 protect-root 与 deny-read", async () => {
    const dataDir = join(root, "home-denied");
    const stateDir = join(dataDir, "state");
    const own = join(dataDir, "worktrees", "1", "43");
    const denied = join(root, "scmem-root");
    for (const d of [own, stateDir, denied]) mkdirSync(d, { recursive: true });
    const logFile = join(root, "denied.log");
    const env = fakeHelper(logFile);
    const writeScope = workerWriteScope({ role: "worker", dataDir, cwd: own, deniedRoots: [denied] })!;
    await prepareOsSandboxForLaunch({ dataDir, stateDir, writeScope, readonly: undefined }, "win32", { env });
    expect(calls(logFile)).toContain(`acl protect-root --state-dir ${stateDir} --path ${denied}`);
    expect(calls(logFile)).toContain(`acl deny-read --state-dir ${stateDir} --path ${denied}`);
  });

  it("writeScope=null 的只读会话（如 claude 侧聊）：同样施加 isolatedReadDir 与 session reader ACL，且绝不调用 allow-worker", async () => {
    const dataDir = join(root, "ro-iso-data");
    const stateDir = join(dataDir, "state");
    const launchDir = join(stateDir, "launch", "77");
    const isoRoot = join(root, "ro-scmem-root");
    const isoAllow = join(isoRoot, "snap-77");
    for (const d of [launchDir, isoAllow]) mkdirSync(d, { recursive: true });
    const logFile = join(root, "ro-iso.log");
    const env = fakeHelper(logFile);
    const readonly = buildReadonlyPolicy({
      homeDir: root,
      stateDir,
      protectedRoots: [dataDir],
      dataDirScope: dataDirReadScope({ dataDir, launchDir }),
      isolatedReadDir: { root: isoRoot, allow: isoAllow },
    });
    await prepareOsSandboxForLaunch({ dataDir, stateDir, writeScope: null, readonly }, "win32", { env });
    const logged = calls(logFile);
    expect(logged).toContain(`acl protect-root --state-dir ${stateDir} --path ${dataDir}`);
    expect(logged).toContain(`acl deny-read --state-dir ${stateDir} --path ${dataDir}`);
    expect(logged).toContain(`acl allow-read --state-dir ${stateDir} --reader 77 --path ${launchDir}`);
    expect(logged).toContain(`acl protect-root --state-dir ${stateDir} --path ${isoRoot}`);
    expect(logged).toContain(`acl deny-read --state-dir ${stateDir} --path ${isoRoot}`);
    expect(logged).toContain(`acl allow-read --state-dir ${stateDir} --reader 77 --path ${isoAllow}`);
    expect(logged.some((line) => line.includes("allow-worker"))).toBe(false);
  });

  it("Win32MxcReadonlyProvider.status()、getWin32MxcSupportStatus 与 formatWin32MxcLogLine 透出精确状态", () => {
    registerWin32MxcReadonlyProvider({
      available: () => false,
      status: () => ({
        available: false,
        reason: "probe_failed",
        detail: "HCS returned 0x80070032",
        warnings: ["no-container"],
        nodeVersion: "24.21.0",
        checkedAt: 123,
      }),
      wrapReadonly: () => {
        throw new Error("not used");
      },
    });
    try {
      const st = getWin32MxcSupportStatus();
      expect(st).toMatchObject({
        available: false,
        reason: "probe_failed",
        detail: "HCS returned 0x80070032",
      });
      const line = formatWin32MxcLogLine(st);
      expect(line).toContain("[win32-mxc] available=false reason=probe_failed");
      expect(line).toContain("HCS returned 0x80070032");
    } finally {
      resetOsSandboxCacheForTest();
    }
  });
});

describe("Windows MXC 只读沙箱封装、策略与负缓存 TTL", () => {
  const fullUiCaps = {
    canBlockClipboardRead: true,
    canBlockClipboardWrite: true,
    canBlockInputInjection: true,
    canBlockInputMethodChanges: true,
    canBlockExternalUiObjects: true,
    canBlockGlobalUiNamespace: true,
    canBlockDesktopSwitching: true,
    canBlockLogoffOrShutdown: true,
    canBlockSystemParameterChanges: true,
    canBlockDisplaySettingsChanges: true,
  };

  it("supportsWin32MxcNodeVersion 按 >=24.21.0 <25 || >=26.8.0 严格判定", () => {
    expect(supportsWin32MxcNodeVersion("24.12.0")).toBe(false);
    expect(supportsWin32MxcNodeVersion("24.20.9")).toBe(false);
    expect(supportsWin32MxcNodeVersion("24.21.0")).toBe(true);
    expect(supportsWin32MxcNodeVersion("v24.22.3")).toBe(true);
    expect(supportsWin32MxcNodeVersion("25.4.0")).toBe(false);
    expect(supportsWin32MxcNodeVersion("26.7.1")).toBe(false);
    expect(supportsWin32MxcNodeVersion("26.8.0")).toBe(true);
  });

  it("probeWin32MxcSupport：识别 base-container，排除需改宿主 DACL 的 appcontainer-dacl，并遵守短暂负缓存 TTL", () => {
    const unsupportedSdk: MxcV1ProbeSurface = {
      probe: () => ({
        warnings: ["BaseContainer unavailable"],
        error: "ProcessContainer requires Windows 11 24H2+",
        probes: {
          baseContainerApiPresent: false,
          nativeCaptureAvailable: false,
          guardedCaptureAvailable: false,
          bfscfgPresent: false,
          bfsCompiledIn: false,
          baseContainerSupportsDenyPaths: false,
          baseContainerSupportsEnumeratePaths: false,
          baseContainerSupportsIngressHostLoopbackAllow: false,
          baseContainerSupportsIdentitylessLoopbackProxy: false,
          isolationSessionAvailable: false,
          hyperlightAvailable: false,
          uiCapabilities: fullUiCaps,
        },
      }),
      getAvailableBackends: () => [],
    };

    const daclTierSdk: MxcV1ProbeSurface = {
      probe: () => ({
        tier: "appcontainer-dacl",
        needsDaclAugmentation: true,
        warnings: ["Falling back to DACL augmentation"],
        probes: {
          baseContainerApiPresent: false,
          nativeCaptureAvailable: false,
          guardedCaptureAvailable: false,
          bfscfgPresent: false,
          bfsCompiledIn: false,
          baseContainerSupportsDenyPaths: false,
          baseContainerSupportsEnumeratePaths: false,
          baseContainerSupportsIngressHostLoopbackAllow: false,
          baseContainerSupportsIdentitylessLoopbackProxy: false,
          isolationSessionAvailable: false,
          hyperlightAvailable: false,
          uiCapabilities: fullUiCaps,
        },
      }),
      getAvailableBackends: () => [],
    };

    const supportedSdk: MxcV1ProbeSurface = {
      probe: () => ({
        tier: "base-container",
        needsDaclAugmentation: false,
        warnings: [],
        probes: {
          baseContainerApiPresent: true,
          nativeCaptureAvailable: true,
          guardedCaptureAvailable: true,
          bfscfgPresent: true,
          bfsCompiledIn: true,
          baseContainerSupportsDenyPaths: true,
          baseContainerSupportsEnumeratePaths: true,
          baseContainerSupportsIngressHostLoopbackAllow: true,
          baseContainerSupportsIdentitylessLoopbackProxy: true,
          isolationSessionAvailable: false,
          hyperlightAvailable: false,
          uiCapabilities: fullUiCaps,
        },
      }),
      getAvailableBackends: () => [
        { backend: "processcontainer", tier: "base-container", capabilities: ["filesystemDeniedPaths"], warnings: [] },
      ],
    };

    expect(
      probeWin32MxcSupport({ platform: "win32", nodeVersion: "24.22.3", loadSdk: () => unsupportedSdk }),
    ).toMatchObject({ available: false, reason: "probe_failed" });

    expect(
      probeWin32MxcSupport({ platform: "win32", nodeVersion: "24.22.3", loadSdk: () => daclTierSdk }),
    ).toMatchObject({ available: false, reason: "dacl_tier_excluded", tier: "appcontainer-dacl" });

    expect(
      probeWin32MxcSupport({ platform: "win32", nodeVersion: "24.12.0", loadSdk: () => supportedSdk }),
    ).toMatchObject({ available: false, reason: "node_version_too_old" });

    expect(
      probeWin32MxcSupport({ platform: "win32", nodeVersion: "24.22.3", loadSdk: () => supportedSdk }),
    ).toMatchObject({ available: true, reason: "ok", tier: "base-container" });

    // 验证模块级缓存的短暂负缓存 TTL（过 WIN_MXC_NEGATIVE_CACHE_TTL_MS 后自动重探，不用永久 null 缓存）
    let fakeNow = 10_000;
    let currentSdk = unsupportedSdk;
    let loadCount = 0;
    resetWin32MxcCacheForTest(() => {
      loadCount += 1;
      return currentSdk;
    });
    try {
      if (process.platform === "win32" && supportsWin32MxcNodeVersion()) {
        expect(probeWin32MxcSupport({ now: () => fakeNow }).available).toBe(false);
        expect(loadCount).toBe(1);
        fakeNow += WIN_MXC_NEGATIVE_CACHE_TTL_MS - 1;
        expect(probeWin32MxcSupport({ now: () => fakeNow }).available).toBe(false);
        expect(loadCount).toBe(1);
        currentSdk = supportedSdk;
        fakeNow += 2;
        expect(probeWin32MxcSupport({ now: () => fakeNow }).available).toBe(true);
        expect(loadCount).toBe(2);
        fakeNow += WIN_MXC_POSITIVE_CACHE_TTL_MS - 1;
        expect(probeWin32MxcSupport({ now: () => fakeNow }).available).toBe(true);
        expect(loadCount).toBe(2);
      }
    } finally {
      resetWin32MxcCacheForTest();
    }
  });

  it("buildWin32MxcFilesystemPolicy & wrapReadonlyWithWin32Mxc：仅放行会话私有临时目录（不放行共享 %TEMP%），工作树与受保护根严格只读，敏感文件禁读且保留 readableFiles 例外", () => {
    const existing = new Set([
      "C:\\",
      "D:\\",
      "C:\\Users\\alice\\AppData\\Local\\Temp",
      "C:\\Users\\alice\\AppData\\Local\\Temp\\ro-session-1",
      "C:\\Users\\alice\\AppData\\Local\\Temp\\fusa-test\\hub-data",
      "C:\\Users\\alice\\.agent-hub",
      "C:\\Users\\alice\\.agent-hub\\state\\ui-token",
      "C:\\Users\\alice\\.agent-hub\\worktrees\\1\\9",
      "D:\\.fusa-wt\\1234abcd",
      "C:\\Users\\alice\\.dsh",
      "C:\\Users\\alice\\.dsh\\.env",
      "D:\\repo\\.env.production",
    ]);

    const policy = buildWin32MxcFilesystemPolicy(
      {
        tmpDir: "C:\\Users\\alice\\AppData\\Local\\Temp\\ro-session-1",
        stateDir: "C:\\Users\\alice\\.agent-hub\\state",
        protectedRoots: [
          "C:\\Users\\alice\\.agent-hub",
          "D:\\.fusa-wt\\1234abcd",
          "C:\\Users\\alice\\AppData\\Local\\Temp\\fusa-test\\hub-data",
        ],
        // 即使误把受保护 worktree 或包含受保护根的父目录（%TEMP%）放进 writableDirs，安全过滤也必须剔除！
        writableDirs: [
          "C:\\Users\\alice\\.dsh",
          "C:\\Users\\alice\\.agent-hub\\worktrees\\1\\9",
          "C:\\Users\\alice\\AppData\\Local\\Temp",
        ],
        secretPaths: [
          "C:\\Users\\alice\\.agent-hub\\state\\ui-token",
          "C:\\Users\\alice\\.dsh\\.env",
          "D:\\repo\\.env.production",
        ],
        readableFiles: ["C:\\Users\\alice\\.dsh\\.env"],
      },
      {
        env: { TEMP: "C:\\Users\\alice\\AppData\\Local\\Temp" },
        exists: (p) => existing.has(p),
        realpath: (p) => p,
        driveRoots: ["C:\\", "D:\\"],
      },
    );

    expect(policy.readonlyPaths).toEqual([
      "C:\\",
      "D:\\",
      "C:\\Users\\alice\\.agent-hub",
      "D:\\.fusa-wt\\1234abcd",
      "C:\\Users\\alice\\AppData\\Local\\Temp\\fusa-test\\hub-data",
      "C:\\Users\\alice\\.dsh\\.env",
    ]);
    expect(policy.readwritePaths).toEqual([
      "C:\\Users\\alice\\AppData\\Local\\Temp\\ro-session-1",
      "C:\\Users\\alice\\.dsh",
    ]);
    expect(policy.deniedPaths).toEqual([
      "C:\\Users\\alice\\.agent-hub\\state\\ui-token",
      "D:\\repo\\.env.production",
    ]);
    expect(policy.clearPolicyOnExit).toBe(true);

    const wrapped = wrapReadonlyWithWin32Mxc(
      { command: "C:\\Users\\alice\\.local\\bin\\agent.exe", args: ["--flag", "v"] },
      {
        tmpDir: "C:\\Users\\alice\\AppData\\Local\\Temp\\ro-session-1",
        stateDir: "C:\\Users\\alice\\.agent-hub\\state",
        protectedRoots: ["C:\\Users\\alice\\.agent-hub"],
        writableDirs: ["C:\\Users\\alice\\.dsh"],
        secretPaths: ["C:\\Users\\alice\\.agent-hub\\state\\ui-token"],
      },
      {
        nodeExecPath: "C:\\Fusa\\node\\node.exe",
        runnerScriptPath: "C:\\Fusa\\daemon\\src\\daemon\\platform\\win32\\mxc-runner.ts",
        ownSandboxOffArgs: ["--no-sandbox"],
        env: { TEMP: "C:\\Users\\alice\\AppData\\Local\\Temp" },
        exists: (p) => existing.has(p),
        realpath: (p) => p,
        driveRoots: ["C:\\"],
      },
    );

    expect(wrapped.command).toBe("C:\\Fusa\\node\\node.exe");
    expect(wrapped.args[0]).toBe("C:\\Fusa\\daemon\\src\\daemon\\platform\\win32\\mxc-runner.ts");
    expect(wrapped.args[1]).toBe("--config-base64");
    const parsedCfg = parseMxcRunnerCliArgs(wrapped.args.slice(1));
    expect(parsedCfg.program).toBe("C:\\Users\\alice\\.local\\bin\\agent.exe");
    expect(parsedCfg.args).toEqual(["--no-sandbox", "--flag", "v"]);
    expect(parsedCfg.network).toEqual({
      egress: { default: "allow" },
      ingress: { default: "deny", hostLoopback: "allow" },
    });
  });

  it("startHubPipeLoopbackBridge：正常转发、请求超限拦截、空闲超时销毁与 close() 零泄漏释放", async () => {
    const { createConnection, createServer } = await import("node:net");
    const sockDir = mkdtempSync(join(tmpdir(), "mxc-br-"));
    const upstreamSock =
      process.platform === "win32"
        ? `\\\\.\\pipe\\fusa-test-br-${process.pid}-${Date.now()}`
        : join(sockDir, "u.sock");

    const upstreamServer = createServer((conn) => {
      conn.on("data", (chunk: Buffer) => {
        if (chunk.toString("utf8").includes("PING")) {
          conn.end("PONG");
        }
      });
    });
    await new Promise<void>((resolve) => upstreamServer.listen(upstreamSock, resolve));

    const bridge = await startHubPipeLoopbackBridge(upstreamSock, {
      idleTimeoutMs: 120,
      maxRequestBytes: 64,
      maxConcurrentConns: 4,
    });
    const port = Number(bridge.endpoint.replace("tcp://127.0.0.1:", ""));
    expect(bridge.endpoint).toBe(`tcp://127.0.0.1:${port}`);

    try {
      // 1. 正常小报文双向转发
      const pong = await new Promise<string>((resolve, reject) => {
        const c = createConnection({ host: "127.0.0.1", port }, () => c.write("PING"));
        let acc = "";
        c.on("data", (d) => (acc += d.toString("utf8")));
        c.on("end", () => resolve(acc));
        c.on("error", reject);
      });
      expect(pong).toBe("PONG");

      // 2. 超过 maxRequestBytes 立即掐断连接
      await new Promise<void>((resolve) => {
        const c = createConnection({ host: "127.0.0.1", port }, () => {
          c.write("X".repeat(256));
        });
        c.on("close", () => resolve());
        c.on("error", () => resolve());
      });

      // 3. 空闲超时立即销毁慢连接
      const idleStart = Date.now();
      await new Promise<void>((resolve) => {
        const c = createConnection({ host: "127.0.0.1", port });
        c.on("close", () => resolve());
        c.on("error", () => resolve());
      });
      expect(Date.now() - idleStart).toBeLessThan(1_500);

      // 4. 挂着慢连接时 close() 强制销毁残余连接并释放端口
      const lingering = createConnection({ host: "127.0.0.1", port });
      await new Promise<void>((resolve) => lingering.once("connect", resolve));
      const lingeringClosed = new Promise<void>((resolve) => {
        lingering.once("close", () => resolve());
        lingering.once("error", () => resolve());
      });
      await bridge.close();
      await lingeringClosed;

      // 关闭后端口必须拒绝新连接
      const refused = await new Promise<boolean>((resolve) => {
        const c = createConnection({ host: "127.0.0.1", port });
        c.once("connect", () => {
          c.destroy();
          resolve(false);
        });
        c.once("error", () => resolve(true));
      });
      expect(refused).toBe(true);
    } finally {
      await bridge.close();
      await new Promise<void>((resolve) => upstreamServer.close(() => resolve()));
      rmSync(sockDir, { recursive: true, force: true });
    }
  });
});

describe("Linux bwrap keeps the host /tmp visible", () => {
  // SSH_AUTH_SOCK, X11 sockets, and files a PM leaves in /tmp for a Worker all live under the host /tmp.
  const mountsOverTmp = (args: readonly string[]) =>
    args.some((arg, i) => (arg === "/tmp" && (args[i - 2] === "--bind" || args[i - 2] === "--ro-bind")) || (arg === "/tmp" && args[i - 1] === "--tmpfs"));

  it("never mounts anything over /tmp in writable or read-only sandboxes and binds the session temp dir at its own path", () => {
    const scope = workerWriteScope({ role: "worker", dataDir: "/home/u/.agent-hub", cwd: "/home/u/.agent-hub/worktrees/1/2" })!;
    const writable = bwrapArgs({ command: "/usr/bin/claude", args: [] }, scope, { uid: 1000, exists: () => true, realpath: (p) => p });
    expect(mountsOverTmp(writable)).toBe(false);
    expect(writable).not.toContain("TMPDIR");

    const readonly = readonlyBwrapArgs(
      { command: "/usr/bin/claude", args: [] },
      { tmpDir: "/tmp/bw-abc123", writableDirs: [], writableFileRegexes: [], secretPaths: [], secretGlobs: [] },
      { uid: 1000, exists: () => true, realpath: (p) => p },
    );
    expect(mountsOverTmp(readonly)).toBe(false);
    const bindIdx = readonly.indexOf("/tmp/bw-abc123");
    expect(readonly.slice(bindIdx - 1, bindIdx + 2)).toEqual(["--bind", "/tmp/bw-abc123", "/tmp/bw-abc123"]);
  });
});
