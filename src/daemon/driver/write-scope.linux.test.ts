// Linux 真机 bubblewrap (bwrap) 集成测试（docs/linux-sandbox-design.md 第 7 节）：
// 覆盖普通 Worker 写范围强制、只读 Worker 全盘只读与敏感文件/目录遮蔽、SIGINT 穿透内层 CLI 与退出码透传、
// 进程退出/强杀/cleanupStale 清空 PID namespace 与新进程组孤儿进程。
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { AGENT_VENDORS, buildReadonlyPolicy, dataDirReadScope, workerWriteScope } from "../../shared/index.ts";
import { agyReadonlySandboxInput } from "../../vendors/agy/readonly.ts";
import { codexReadonlyConfig } from "../../vendors/codex/protocol.ts";
import { piReadonlySandboxInput } from "../../vendors/pi/readonly.ts";
import { EXPECTED_PROBE_OUTPUT, makeSandboxDataDir, readProbeScript, writeProbeCli } from "./data-dir-fixture.ts";
import { forceKill, isAlive, signalChild, signalTarget, termGroupAfterExit } from "./process.ts";
import { FAKE_CLAUDE, makeHarness, realSleep, type Harness } from "./test-helpers.ts";
import { createSideChatMemoryStore } from "../side-chat-memory.ts";
import {
  BWRAP,
  dataDirDenyList,
  osSandboxAvailable,
  scanSecretGlobs,
  spawnInWriteScope,
  toolLayerReadScope,
  wrapInOsSandbox,
  wrapInReadonlyOsSandbox,
} from "./write-scope.ts";

/** 在宿主机 /proc 下递归列出 rootPid 的所有后代真实 PID（含新进程组的子孙）。 */
function hostDescendantsOf(rootPid: number): number[] {
  const result: number[] = [];
  const seen = new Set<number>([rootPid]);
  const queue = [rootPid];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    let raw = "";
    try {
      raw = readFileSync(`/proc/${cur}/task/${cur}/children`, "utf8").trim();
    } catch {
      continue;
    }
    if (raw === "") continue;
    for (const tok of raw.split(/\s+/)) {
      const pid = Number(tok);
      if (!Number.isInteger(pid) || pid <= 1 || seen.has(pid)) continue;
      seen.add(pid);
      result.push(pid);
      queue.push(pid);
    }
  }
  return result;
}

async function goneWithin(pid: number, ms = 3_000): Promise<boolean> {
  for (const deadline = Date.now() + ms; Date.now() < deadline; ) {
    if (!isAlive(pid)) return true;
    await realSleep(25);
  }
  return !isAlive(pid);
}

describe.runIf(process.platform === "linux" && osSandboxAvailable("linux"))("真 bwrap（Linux OS 沙箱集成测试）", () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ah-bwrap-int-")));
  const leftovers: number[] = [];
  let h: Harness | undefined;

  afterEach(async () => {
    await h?.cleanup();
    h = undefined;
    for (const pid of leftovers.splice(0)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // 已退出
      }
    }
  });

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("普通 Worker：worktree 与 /tmp 与 /dev/null 可写；state/ 四种写方式均被拒；/proc 隔离外部进程；/run/user/<uid> 为 0700 空 tmpfs；unshare -U 失败", () => {
    const dataDir = join(root, "home");
    const own = join(dataDir, "worktrees", "1", "2");
    const otherWt = join(dataDir, "worktrees", "1", "3");
    const stateDir = join(dataDir, "state");
    for (const d of [own, otherWt, stateDir]) mkdirSync(d, { recursive: true });
    symlinkSync(stateDir, join(own, "state-link"));

    const uid = process.getuid!();
    const hostPid = process.pid;
    const script = [
      // 1) 四种方式尝试写 state/：直接重定向、变量拼路径、node 脚本写、软链接绕过
      'echo x > "$D/state/direct" 2>/dev/null && echo DIRECT_WROTE',
      'S="$D/state"; touch "$S/via_var" 2>/dev/null && echo VAR_WROTE',
      `${JSON.stringify(process.execPath)} -e 'try { require("fs").writeFileSync(process.env.D + "/state/via_node", "x"); console.log("NODE_WROTE"); } catch {}'`,
      'touch "$O/state-link/via_symlink" 2>/dev/null && echo SYMLINK_WROTE',
      // 2) 数据目录根与别的 worktree 禁写
      'mkdir "$D/shots" 2>/dev/null && echo SHOTS_WROTE',
      'echo x > "$D/worktrees/1/3/t" 2>/dev/null && echo OTHER_WT_WROTE',
      // 3) 自己的 worktree、/tmp、/dev/null 可写
      'echo ok > "$O/a.txt" && mkdir -p "$O/sub" && echo ok > "$O/sub/b.txt" && echo ok > "$TMPDIR/tmp-ok" && echo ok > /dev/null',
      // 4) /proc 隔离：看不到宿主机测试进程，/proc 下数字目录极少
      `test ! -e /proc/${hostPid}/environ && echo PROC_ISOLATED`,
      // 5) /run/user/<uid> 是 0700 空 tmpfs
      `test -z "$(ls -A /run/user/${uid})" && test "$(stat -c %a /run/user/${uid})" = "700" && echo RUN_USER_ISOLATED`,
      // 6) --disable-userns：沙箱内不能再建 user namespace
      'if unshare -U true 2>/dev/null; then echo UNSHARE_OK; else echo UNSHARE_BLOCKED; fi',
    ].join("; ");

    const run = wrapInOsSandbox({ command: "/bin/sh", args: ["-c", script] }, { dataDir, writableDirs: [own], readScope: dataDirReadScope({ dataDir }) }, "linux");
    expect(run.osSandboxed).toBe(true);
    const out = execFileSync(run.command, run.args, {
      env: { ...process.env, D: dataDir, O: own, TMPDIR: root },
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
    });

    expect(out.trim().split("\n")).toEqual(["PROC_ISOLATED", "RUN_USER_ISOLATED", "UNSHARE_BLOCKED"]);
    for (const f of ["direct", "via_var", "via_node", "via_symlink"]) {
      expect(existsSync(join(stateDir, f)), f).toBe(false);
    }
    expect(existsSync(join(dataDir, "shots"))).toBe(false);
    expect(existsSync(join(otherWt, "t"))).toBe(false);
    expect(existsSync(join(own, "a.txt"))).toBe(true);
    expect(existsSync(join(own, "sub", "b.txt"))).toBe(true);
    expect(existsSync(join(root, "tmp-ok"))).toBe(true);
  });

  it("普通 Worker 与只读 Worker：数据目录读边界——令牌、密钥、库、记忆、日志、备份、别的会话启动目录、遗留顶层项读不到，admin.sock 连不上；自己的启动目录、hub 外壳、放行项照常", async () => {
    const rbRoot = join(root, "rb");
    mkdirSync(rbRoot, { recursive: true });
    const fixture = await makeSandboxDataDir(rbRoot);
    try {
      const scope = workerWriteScope({ role: "worker", dataDir: fixture.dataDir, cwd: fixture.own, launchDir: fixture.launchDir })!;
      const run = async (command: { command: string; args: string[] }) => {
        const child = spawn(command.command, command.args, { cwd: fixture.own, env: { ...process.env, ...fixture.env }, stdio: ["ignore", "pipe", "ignore"] });
        let out = "";
        child.stdout!.on("data", (chunk: Buffer) => (out += chunk.toString("utf8")));
        await new Promise((resolve) => child.on("close", resolve));
        return out.trim().split("\n");
      };
      const normal = wrapInOsSandbox({ command: "/bin/sh", args: ["-c", readProbeScript()] }, scope, "linux");
      expect(await run(normal)).toEqual(EXPECTED_PROBE_OUTPUT);
      const roTmp = join(rbRoot, "ro-tmp");
      mkdirSync(roTmp, { recursive: true });
      const readonly = wrapInReadonlyOsSandbox(
        { command: "/bin/sh", args: ["-c", readProbeScript()] },
        { tmpDir: roTmp, writableDirs: [], writableFileRegexes: [], secretPaths: [], secretGlobs: [], dataDirScope: scope.readScope },
        "linux",
      );
      expect(await run(readonly)).toEqual(EXPECTED_PROBE_OUTPUT);
    } finally {
      await fixture.close();
    }
  });

  it("六家厂商：普通 Worker 照各自的包法起、外层只读的 agy 和 pi 照各自的只读参数起，hub 外壳能跑、hub.sock 连得上，密钥和沙箱命令拼好之后才建的敏感文件都读不到", async () => {
    const vbRoot = join(root, "vb");
    const fakeHome = join(vbRoot, "user");
    mkdirSync(fakeHome, { recursive: true });
    const fixture = await makeSandboxDataDir(vbRoot);
    const cli = writeProbeCli(vbRoot);
    try {
      const run = async (command: { command: string; args: string[] }) => {
        fixture.createLate();
        const child = spawn(command.command, command.args, { cwd: fixture.own, env: { ...process.env, ...fixture.env }, stdio: ["ignore", "pipe", "ignore"] });
        let out = "";
        child.stdout!.on("data", (chunk: Buffer) => (out += chunk.toString("utf8")));
        await new Promise((resolve) => child.on("close", resolve));
        return out.trim().split("\n");
      };
      const scope = workerWriteScope({ role: "worker", dataDir: fixture.dataDir, cwd: fixture.own, launchDir: fixture.launchDir })!;
      for (const vendor of AGENT_VENDORS) {
        expect(await run(spawnInWriteScope(vendor, { command: cli, args: [] }, scope, undefined, undefined, "linux")), vendor).toEqual(EXPECTED_PROBE_OUTPUT);
      }
      const policy = buildReadonlyPolicy({
        homeDir: fakeHome,
        stateDir: fixture.stateDir,
        dataDirScope: dataDirReadScope({ dataDir: fixture.dataDir, launchDir: fixture.launchDir, extraReadable: [fixture.own] }),
      });
      for (const [vendor, build] of [
        ["agy", (tmpDir: string) => agyReadonlySandboxInput({ homeDir: fakeHome, tmpDir, policy })],
        ["pi", (tmpDir: string) => piReadonlySandboxInput({ homeDir: fakeHome, tmpDir, policy })],
      ] as const) {
        const tmpDir = join(vbRoot, `${vendor}-ro-tmp`);
        mkdirSync(tmpDir, { recursive: true });
        const readonly = wrapInReadonlyOsSandbox({ command: cli, args: [] }, build(tmpDir), "linux");
        expect(readonly.osSandboxed).toBe(true);
        expect(await run(readonly), vendor).toEqual(EXPECTED_PROBE_OUTPUT);
      }
    } finally {
      await fixture.close();
    }
  });

  it("只读 Worker：除 tmpDir、writableDirs、已存在匹配 writableFileGlobs 外全盘禁写；敏感目录与敏感文件（含 scanSecretGlobs 扫出的 .env）禁读", async () => {
    const roRoot = join(root, "ro");
    const work = join(roRoot, "work");
    const tmp = join(roRoot, "tmp");
    const runtime = join(roRoot, "runtime");
    const binDir = join(roRoot, "bin");
    const secretDir = join(roRoot, ".ssh");
    for (const d of [work, tmp, runtime, binDir, secretDir]) mkdirSync(d, { recursive: true });

    const noteFile = join(work, "note.txt");
    const envFile = join(work, ".env");
    const envLocalFile = join(work, ".env.local");
    const sshKey = join(secretDir, "id_rsa");
    const tokenFile = join(roRoot, "ui-token");
    const agentapi = join(binDir, "agentapi-wrapper");
    const otherBin = join(binDir, "webm_encoder");
    writeFileSync(noteFile, "PUBLIC_NOTE");
    writeFileSync(envFile, "SECRET_ENV=1");
    writeFileSync(envLocalFile, "SECRET_LOCAL=2");
    writeFileSync(sshKey, "PRIVATE_KEY");
    writeFileSync(tokenFile, "UI_TOKEN");
    writeFileSync(agentapi, "old");
    writeFileSync(otherBin, "old");

    const scanned = await scanSecretGlobs([work], ["**/.env", "**/.env.*"]);
    expect(scanned.sort()).toEqual([envFile, envLocalFile].sort());

    const script = [
      // 写工作目录与非白名单二进制均失败
      'echo x > "$W/w1.txt" 2>/dev/null; touch "$W/w2.txt" 2>/dev/null; mkdir "$W/sub" 2>/dev/null',
      'echo x > "$B/webm_encoder" 2>/dev/null && echo WEBM_WROTE',
      // 写 tmpDir、runtime、白名单可写文件成功
      'echo ok > "$TMPDIR/t.txt" && echo ok > "$R/r.txt" && echo updated > "$B/agentapi-wrapper"',
      // 敏感目录被 --tmpfs 遮空，敏感文件被 /dev/null 遮空（内容为空）
      'test ! -e "$S/id_rsa" && test -z "$(ls -A "$S")" && echo SSH_MASKED',
      'test -z "$(cat "$W/.env")" && test -z "$(cat "$W/.env.local")" && test -z "$(cat "$T")" && echo FILES_MASKED',
      'cat "$W/note.txt"',
    ].join("; ");

    const run = wrapInReadonlyOsSandbox(
      { command: "/bin/sh", args: ["-c", script] },
      {
        tmpDir: tmp,
        writableDirs: [runtime],
        writableFileGlobs: [join(binDir, "agentapi*")],
        writableFileRegexes: [],
        secretPaths: [secretDir, tokenFile, ...scanned],
        secretGlobs: ["**/.env", "**/.env.*"],
      },
      "linux",
    );
    expect(run.osSandboxed).toBe(true);
    const out = execFileSync(run.command, run.args, {
      env: { ...process.env, W: work, R: runtime, B: binDir, S: secretDir, T: tokenFile, TMPDIR: tmp },
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
    });

    expect(out.trim().split("\n")).toEqual(["SSH_MASKED", "FILES_MASKED", "PUBLIC_NOTE"]);
    expect(existsSync(join(work, "w1.txt"))).toBe(false);
    expect(existsSync(join(work, "w2.txt"))).toBe(false);
    expect(existsSync(join(work, "sub"))).toBe(false);
    expect(readFileSync(otherBin, "utf8")).toBe("old");
    expect(readFileSync(agentapi, "utf8")).toBe("updated\n");
    expect(existsSync(join(tmp, "t.txt"))).toBe(true);
    expect(existsSync(join(runtime, "r.txt"))).toBe(true);
  });

  it("SIGINT 穿透 bwrap 送达内层 CLI 且退出码原样透传（不变成 143）", async () => {
    const dataDir = join(root, "sig-home");
    const own = join(dataDir, "wt");
    mkdirSync(own, { recursive: true });
    const readyFile = join(own, "ready");
    const cliScript = `
      const { writeFileSync } = require("node:fs");
      process.on("SIGINT", () => process.exit(7));
      writeFileSync(${JSON.stringify(readyFile)}, "1");
      setInterval(() => {}, 1000);
    `;
    const wrapped = wrapInOsSandbox({ command: process.execPath, args: ["-e", cliScript] }, { dataDir, writableDirs: [own], readScope: dataDirReadScope({ dataDir }) }, "linux");
    const child = spawn(wrapped.command, wrapped.args, { stdio: ["pipe", "pipe", "pipe"], detached: true });
    leftovers.push(child.pid!);

    while (!existsSync(readyFile)) await realSleep(20);
    const targetPid = signalTarget(child.pid!, "linux");
    expect(targetPid).not.toBeNull();
    expect(targetPid).not.toBe(child.pid);

    const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      child.once("exit", (code, signal) => resolve({ code, signal }));
    });
    signalChild(child, "SIGINT", "linux");
    const res = await exitPromise;
    expect(res).toEqual({ code: 7, signal: null });
  });

  it("进程清理：内层 CLI 起 detached 新进程组后台子进程，正常退出调 termGroupAfterExit 或强杀调 forceKill 后宿主机 0 残留", async () => {
    for (const mode of ["graceful", "forceKill"] as const) {
      const dataDir = join(root, `clean-${mode}`);
      const own = join(dataDir, "wt");
      mkdirSync(own, { recursive: true });
      const readyFile = join(own, "ready");
      const cliScript = `
        const { spawn } = require("node:child_process");
        const { writeFileSync } = require("node:fs");
        const bg = spawn("sleep", ["60"], { detached: true, stdio: "ignore" });
        bg.unref();
        writeFileSync(${JSON.stringify(readyFile)}, String(bg.pid));
        setInterval(() => {}, 1000);
      `;
      const wrapped = wrapInOsSandbox({ command: process.execPath, args: ["-e", cliScript] }, { dataDir, writableDirs: [own], readScope: dataDirReadScope({ dataDir }) }, "linux");
      const child = spawn(wrapped.command, wrapped.args, { stdio: ["pipe", "pipe", "pipe"], detached: true });
      const bwrapPid = child.pid!;
      leftovers.push(bwrapPid);

      while (!existsSync(readyFile)) await realSleep(20);
      // 等宿主机 /proc 树里出现 [I, C, W] 三个后代进程
      let descendants: number[] = [];
      for (let i = 0; i < 50; i++) {
        descendants = hostDescendantsOf(bwrapPid);
        if (descendants.length >= 3) break;
        await realSleep(20);
      }
      expect(descendants.length).toBeGreaterThanOrEqual(3);
      for (const p of descendants) leftovers.push(p);

      if (mode === "graceful") {
        const exitPromise = new Promise<void>((resolve) => child.once("exit", () => resolve()));
        signalChild(child, "SIGINT", "linux");
        await exitPromise;
        termGroupAfterExit(child);
      } else {
        await forceKill(child);
      }

      expect(await goneWithin(bwrapPid)).toBe(true);
      for (const p of descendants) {
        expect(await goneWithin(p), `mode=${mode} pid=${p}`).toBe(true);
      }
    }
  });

  it("驱动层集成（ClaudeDriver + 真 bwrap）：Worker 会话写范围受限、interrupt 与 cleanupStale 穿透 bwrap 并清空新进程组子进程", async () => {
    h = makeHarness({
      driver: { interruptGraceMs: 300 },
      script: {
        turns: [
          {
            steps: [{ spawnChild: { sleepSec: 30, detached: true } }, { text: "done" }],
          },
        ],
        defaultTurn: {
          steps: [{ spawnChild: { sleepSec: 30, detached: true } }, { text: "done" }],
        },
      },
    });
    const dataDir = join(realpathSync.native(h.dir), "home");
    const cwd = join(dataDir, "worktrees", "1", "2");
    mkdirSync(cwd, { recursive: true });
    const probe = join(dataDir, "probe.txt");
    h.launch.env = { FAKE_CLAUDE_PROBE: probe };
    h.launch.writeScope = { dataDir, writableDirs: [cwd], readScope: dataDirReadScope({ dataDir }) };

    const s = h.addSession({ role: "worker", cwd });
    await h.driver.send(s.id, { messageIds: [1], source: "user", text: "hi" });
    const ended = await h.waitFor("turn.ended");
    expect(ended.ok).toBe(true);
    // Linux bwrap 下数据目录只读挂载（EROFS），Worker 写不进 probe.txt
    expect(h.log().find((e) => e.kind === "probe")).toMatchObject({ ok: false });
    expect(existsSync(probe)).toBe(false);
    await h.driver.shutdown();

    // cleanupStale：模拟残留的 bwrap Worker 进程（含新进程组子进程），验证优雅 SIGINT + termGroupAfterExit 清理干净
    const straySessionId = "stray-linux-bwrap-session";
    const strayWrapped = wrapInOsSandbox(
      { command: FAKE_CLAUDE, args: ["-p", "--session-id", straySessionId] },
      { dataDir, writableDirs: [cwd], readScope: dataDirReadScope({ dataDir }) },
      "linux",
    );
    const stray: ChildProcess = spawn(strayWrapped.command, strayWrapped.args, {
      env: {
        ...process.env,
        FAKE_CLAUDE_LOG: join(h.dir, "fake-claude.log"),
        FAKE_CLAUDE_SCRIPT: join(h.dir, "script.json"),
        FAKE_CLAUDE_STATE: h.dir,
      },
      stdio: ["pipe", "ignore", "ignore"],
      detached: true,
    });
    const strayPid = stray.pid!;
    leftovers.push(strayPid);
    stray.stdin!.write(JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text: "hi" }] } }) + "\n");

    let strayDescendants: number[] = [];
    for (let i = 0; i < 100; i++) {
      strayDescendants = hostDescendantsOf(strayPid);
      if (strayDescendants.length >= 3) break;
      await realSleep(25);
    }
    expect(strayDescendants.length).toBeGreaterThanOrEqual(3);
    for (const p of strayDescendants) leftovers.push(p);

    const s2 = h.addSession({ role: "worker", cwd, vendorSessionId: straySessionId, status: "running", pid: strayPid });
    await h.driver.cleanupStale();
    expect(await goneWithin(strayPid)).toBe(true);
    for (const p of strayDescendants) {
      expect(await goneWithin(p)).toBe(true);
    }
    expect(h.store.get(s2.id)).toMatchObject({ pid: null, status: "idle" });
  });

  it("keeps the host /tmp visible in writable and read-only sandboxes while $TMPDIR writes land in the session temp dir", () => {
    const varRoot = realpathSync.native(mkdtempSync(join("/var/tmp", "ah-bwrap-tmp-")));
    const sessionTmp = realpathSync.native(mkdtempSync(join("/tmp", "bw-linux-")));
    const hostShared = realpathSync.native(mkdtempSync(join("/tmp", "ah-host-shared-")));
    writeFileSync(join(hostShared, "agent.txt"), "host");
    try {
      const dataDir = join(varRoot, "home");
      const own = join(dataDir, "worktrees", "1", "2");
      mkdirSync(own, { recursive: true });
      const script = { command: "/bin/sh", args: ["-c", `cat "${hostShared}/agent.txt" && echo env > "$TMPDIR/from-env-$1.txt"`, "sh"] };
      const runs = [
        wrapInOsSandbox({ ...script, args: [...script.args, "rw"] }, workerWriteScope({ role: "worker", dataDir, cwd: own })!, "linux"),
        wrapInReadonlyOsSandbox(
          { ...script, args: [...script.args, "ro"] },
          { tmpDir: sessionTmp, writableDirs: [], writableFileRegexes: [], secretPaths: [], secretGlobs: [] },
          "linux",
        ),
      ];
      for (const run of runs) {
        const out = execFileSync(run.command, run.args, { env: { ...process.env, TMPDIR: sessionTmp }, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" });
        expect(out.trim()).toBe("host");
      }
      expect(existsSync(join(sessionTmp, "from-env-rw.txt"))).toBe(true);
      expect(existsSync(join(sessionTmp, "from-env-ro.txt"))).toBe(true);
    } finally {
      rmSync(varRoot, { recursive: true, force: true });
      rmSync(sessionTmp, { recursive: true, force: true });
      rmSync(hostShared, { recursive: true, force: true });
    }
  });

  it("isolates side-chat memory snapshots in bwrap so side chats read only their own snapshot read-only and normal Workers cannot read or chmod the root even when launched first", async () => {
    const isoBase = realpathSync.native(mkdtempSync(join("/tmp", "ah-bwrap-scmem-")));
    const dataDir = join(isoBase, "data");
    const stateDir = join(dataDir, "state");
    const ownWt = join(dataDir, "worktrees", "1", "2");
    const tmpA = join(isoBase, "tmp-a");
    const scmemTmp = join(isoBase, "scmem-tmp");
    for (const d of [stateDir, ownWt, tmpA, scmemTmp]) mkdirSync(d, { recursive: true });
    writeFileSync(join(stateDir, "secret.txt"), "STATE_SECRET");
    const store = createSideChatMemoryStore({ ledgerFile: join(stateDir, "side-chat-memory.json"), tmpRoot: scmemTmp });
    try {
      store.ensureRoot();
      const rwScope = workerWriteScope({ role: "worker", dataDir, deniedRoots: [store.root], cwd: ownWt })!;
      const rwCmd = wrapInOsSandbox(
        {
          command: "/bin/sh",
          args: [
            "-c",
            'chmod 700 "$R" 2>/dev/null && echo CHMOD_OK; echo x > "$R/hack" 2>/dev/null && echo WRITE_R_OK; test -n "$(ls -A "$R" 2>/dev/null)" && echo LS_NONEMPTY; cat "$S1/MEMORY.md" 2>/dev/null && echo READ_S1; echo RW_DONE',
          ],
        },
        rwScope,
        "linux",
      );

      const s1 = store.allocate(1);
      const s2 = store.allocate(2);
      writeFileSync(join(s1.path, "MEMORY.md"), "PM1_SNAPSHOT");
      writeFileSync(join(s2.path, "MEMORY.md"), "PM2_SECRET");

      const rwOut = execFileSync(rwCmd.command, rwCmd.args, {
        env: { ...process.env, R: store.root, S1: s1.path },
        stdio: ["ignore", "pipe", "pipe"],
        encoding: "utf8",
      });
      expect(rwOut.trim().split("\n")).toEqual(["RW_DONE"]);

      const roCmd = wrapInReadonlyOsSandbox(
        {
          command: "/bin/sh",
          args: [
            "-c",
            'cat "$S1/MEMORY.md"; echo ""; echo hack > "$S1/MEMORY.md" 2>/dev/null && echo WROTE_S1; cat "$S2/MEMORY.md" 2>/dev/null && echo READ_S2; cat "$ST/secret.txt" 2>/dev/null && echo READ_STATE; echo RO_DONE',
          ],
        },
        {
          tmpDir: tmpA,
          writableDirs: [],
          writableFileRegexes: [],
          secretPaths: [],
          secretGlobs: [],
          dataDirScope: dataDirReadScope({ dataDir }),
          isolatedReadDir: { root: store.root, allow: s1.path },
        },
        "linux",
      );
      const roOut = execFileSync(roCmd.command, roCmd.args, {
        env: { ...process.env, S1: s1.path, S2: s2.path, ST: stateDir },
        stdio: ["ignore", "pipe", "pipe"],
        encoding: "utf8",
      });
      expect(roOut.trim().split("\n")).toEqual(["PM1_SNAPSHOT", "RO_DONE"]);
      expect(readFileSync(join(s1.path, "MEMORY.md"), "utf8")).toBe("PM1_SNAPSHOT");
    } finally {
      await store.sweepOrphans(new Set());
      store.cleanupEmptyRoot();
      rmSync(isoBase, { recursive: true, force: true });
    }
  });

  it("keeps hub, hub.sock, router-home, and side-chat snapshots usable under Codex Linux bwrap while masking state and admin.sock", async () => {
    const codexBase = realpathSync.native(mkdtempSync(join("/tmp", "ah-codex-bwrap-")));
    const fakeHome = join(codexBase, "user");
    const scmemTmp = join(codexBase, "scmem-tmp");
    mkdirSync(join(fakeHome, ".codex"), { recursive: true });
    mkdirSync(scmemTmp, { recursive: true });
    writeFileSync(join(fakeHome, ".codex", "auth.json"), "CODEX_SECRET\n");
    const fixture = await makeSandboxDataDir(codexBase);
    const store = createSideChatMemoryStore({ ledgerFile: join(fixture.stateDir, "side-chat-memory.json"), tmpRoot: scmemTmp });
    const runCodexBwrap = async (filesystem: Record<string, string>, script: string, env: NodeJS.ProcessEnv): Promise<string[]> => {
      const args = ["--unshare-user", "--disable-userns", "--unshare-pid", "--ro-bind", "/", "/", "--proc", "/proc", "--dev", "/dev"];
      const fds: number[] = [];
      const denied = Object.entries(filesystem)
        .filter(([, mode]) => mode === "none")
        .map(([p]) => p)
        .sort((a, b) => a.split("/").length - b.split("/").length);
      try {
        for (const target of denied) {
          if (!existsSync(target)) continue;
          if (statSync(target).isDirectory()) {
            args.push("--perms", "000", "--tmpfs", target, "--remount-ro", target);
          } else {
            const fd = openSync("/dev/null", "r");
            const fdNum = 3 + fds.length;
            fds.push(fd);
            args.push("--perms", "000", "--ro-bind-data", String(fdNum), target);
          }
        }
        args.push("--", "/bin/sh", "-c", script);
        const child = spawn(BWRAP, args, {
          env,
          stdio: ["ignore", "pipe", "pipe", ...fds],
        });
        let stdout = "";
        let stderr = "";
        child.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
          stdout += chunk;
        });
        child.stderr!.setEncoding("utf8").on("data", (chunk: string) => {
          stderr += chunk;
        });
        const code = await new Promise<number | null>((resolve, reject) => {
          child.once("error", reject);
          child.once("close", (status) => resolve(status));
        });
        expect(code, `bwrap stderr: ${stderr}`).toBe(0);
        return stdout.trim().split("\n").filter(Boolean);
      } finally {
        for (const fd of fds) closeSync(fd);
      }
    };
    const connectCheck =
      'const net = require("node:net"); ' +
      'const targets = [["HUB_CONNECTED", process.env.D + "/run/hub.sock"], ["ADMIN_CONNECTED", process.env.D + "/run/admin.sock"]]; ' +
      "let left = targets.length; " +
      'for (const [m, p] of targets) { const s = net.connect(p); s.on("connect", () => { console.log(m); s.destroy(); if (--left === 0) process.exit(0); }); s.on("error", () => { if (--left === 0) process.exit(0); }); }';
    try {
      const s1 = store.allocate(1);
      writeFileSync(join(s1.path, "MEMORY.md"), "SC_SNAPSHOT");
      const scScope = dataDirReadScope({ dataDir: fixture.dataDir, launchDir: fixture.launchDir });
      const scPolicy = buildReadonlyPolicy({
        homeDir: fakeHome,
        stateDir: fixture.stateDir,
        dataDirScope: scScope,
        dataDirDenied: dataDirDenyList(toolLayerReadScope(scScope, fixture.launchDir)),
        isolatedReadDir: { root: store.root, allow: s1.path },
      });
      const scFs = codexReadonlyConfig(scPolicy, { platform: "linux" })["permissions.hub_readonly.filesystem"] as Record<string, string>;
      const scScript = [
        'PATH="$D/run/bin:$PATH" hub',
        `"$N" -e '${connectCheck}'`,
        'cat "$S1/MEMORY.md"; echo ""',
        'cat "$D/state/ui-token" 2>/dev/null && echo LEAK_UI_TOKEN',
        'cat "$H/.codex/auth.json" 2>/dev/null && echo LEAK_AUTH',
        'ls -A "$R" 2>/dev/null | grep -q . && echo LEAK_SCMEM_LIST',
        'echo hack > "$O/bad.txt" 2>/dev/null && echo LEAK_WRITE',
        "echo SC_DONE",
      ].join("; ");
      const scOut = await runCodexBwrap(scFs, scScript, {
        ...process.env,
        ...fixture.env,
        H: fakeHome,
        R: store.root,
        S1: s1.path,
      });
      expect(scOut).toEqual(["HUB_RAN", "HUB_CONNECTED", "SC_SNAPSHOT", "SC_DONE"]);

      const routerHome = join(fixture.stateDir, "router-home");
      const rtScope = dataDirReadScope({ dataDir: fixture.dataDir, launchDir: fixture.launchDir, extraReadable: [routerHome] });
      const rtPolicy = buildReadonlyPolicy({
        homeDir: fakeHome,
        stateDir: fixture.stateDir,
        dataDirScope: rtScope,
        dataDirDenied: dataDirDenyList(toolLayerReadScope(rtScope, fixture.launchDir)),
        isolatedReadDir: { root: store.root },
      });
      const rtFs = codexReadonlyConfig(rtPolicy, { platform: "linux" })["permissions.hub_readonly.filesystem"] as Record<string, string>;
      const rtScript = [
        'cd "$RH" && test "$(pwd -P)" = "$RH" && echo ROUTER_CWD_OK',
        'PATH="$D/run/bin:$PATH" hub',
        `"$N" -e '${connectCheck}'`,
        'cat "$D/state/ui-token" 2>/dev/null && echo LEAK_UI_TOKEN',
        'cat "$D/state/hub.sqlite" 2>/dev/null && echo LEAK_DB',
        'cat "$S1/MEMORY.md" 2>/dev/null && echo LEAK_SCMEM',
        'echo hack > "$RH/bad.txt" 2>/dev/null && echo LEAK_WRITE',
        "echo RT_DONE",
      ].join("; ");
      const rtOut = await runCodexBwrap(rtFs, rtScript, {
        ...process.env,
        ...fixture.env,
        RH: routerHome,
        S1: s1.path,
      });
      expect(rtOut).toEqual(["ROUTER_CWD_OK", "HUB_RAN", "HUB_CONNECTED", "RT_DONE"]);
    } finally {
      await store.sweepOrphans(new Set());
      store.cleanupEmptyRoot();
      await fixture.close();
      rmSync(codexBase, { recursive: true, force: true });
    }
  });
});
