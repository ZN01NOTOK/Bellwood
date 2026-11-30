import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AGENT_VENDORS, buildReadonlyPolicy, dataDirReadScope, vendorSpec } from "../../shared/index.ts";
import { agyReadonlySandboxInput } from "../../vendors/agy/readonly.ts";
import { piReadonlySandboxInput } from "../../vendors/pi/readonly.ts";
import { buildWin32MxcFilesystemPolicy } from "../platform/index.ts";
import { sandboxAllowsNestedSandbox } from "../../../test/sandbox-probes.ts";
import { makeSandboxDataDir, type SandboxDataDir } from "./data-dir-fixture.ts";
import {
  BWRAP,
  SANDBOX_EXEC,
  bwrapProbeArgs,
  readonlyBwrapArgs,
  readonlySeatbeltDeviceRules,
  readonlySeatbeltProfile,
  wrapInReadonlyOsSandbox,
  type ReadonlySandboxInput,
} from "./write-scope.ts";

const EXPECTED_DEVICE_RULES: readonly string[] = [
  "(allow pseudo-tty)",
  '(allow file-write-data (literal "/dev/null") (literal "/dev/zero") (literal "/dev/dtracehelper") (literal "/dev/tty") (literal "/dev/ptmx") (regex #"^/dev/fd/"))',
  '(deny file-read-data (regex #"^/dev/ttys[0-9]+$"))',
  '(allow file-read-data file-write-data (require-all (regex #"^/dev/ttys[0-9]+$") (extension "com.apple.sandbox.pty")))',
];

const canRunSandboxExec = process.platform === "darwin" && sandboxAllowsNestedSandbox();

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

interface ExternalPtyHandle {
  slavePath: string;
  close(): Promise<void>;
}

async function openExternalPtyOnHost(): Promise<ExternalPtyHandle> {
  const holder = spawn(
    "python3",
    [
      "-c",
      [
        "import os, pty, sys",
        "m, s = pty.openpty()",
        "try:",
        "    print(os.ttyname(s), flush=True)",
        "    sys.stdin.read()",
        "finally:",
        "    os.close(s)",
        "    os.close(m)",
      ].join("\n"),
    ],
    { stdio: ["pipe", "pipe", "pipe"] },
  );

  const slavePath = await new Promise<string>((resolve, reject) => {
    let out = "";
    let err = "";
    holder.stdout.setEncoding("utf8");
    holder.stderr.setEncoding("utf8");
    holder.stdout.on("data", (chunk: string) => {
      out += chunk;
      const nl = out.indexOf("\n");
      if (nl >= 0) resolve(out.slice(0, nl).trim());
    });
    holder.stderr.on("data", (chunk: string) => {
      err += chunk;
    });
    holder.once("error", reject);
    holder.once("exit", (code) => {
      if (!out.includes("\n")) reject(new Error(`External PTY holder exited early (${code}): ${err}`));
    });
  });

  return {
    slavePath,
    close: async () => {
      const closed = new Promise<void>((resolve) => {
        if (holder.exitCode !== null || holder.signalCode !== null) {
          resolve();
          return;
        }
        holder.once("close", () => resolve());
      });
      holder.stdin.end();
      await closed;
    },
  };
}

describe("S1: readonlySeatbeltDeviceRules and readonlySeatbeltProfile least-privilege PTY contract", () => {
  const sampleInput: ReadonlySandboxInput = {
    tmpDir: "/private/tmp/ro-pty-1",
    writableDirs: ["/Users/u/.gemini/antigravity-cli/conversations", "/Users/u/.cache"],
    writableFileRegexes: ["^/Users/u/\\.gemini/antigravity-cli/bin/agentapi[^/]*$"],
    secretPaths: ["/Users/u/.ssh", "/Users/u/.aws"],
    secretGlobs: ["**/.env", "**/.env.*"],
    readableFiles: ["/Users/u/Library/Keychains"],
    dataDirScope: dataDirReadScope({
      dataDir: "/Users/u/.agent-hub",
      launchDir: "/Users/u/.agent-hub/state/launch/2098",
      extraReadable: ["/Users/u/repo"],
    }),
  };

  it("returns exact least-privilege macOS device and PTY rules", () => {
    expect(readonlySeatbeltDeviceRules()).toEqual(EXPECTED_DEVICE_RULES);
  });

  it("places device and PTY rules directly after (deny file-write*) without wildcard /dev/tty or file-write* device grants", () => {
    const lines = readonlySeatbeltProfile(sampleInput).split("\n");
    expect(lines.slice(0, 3)).toEqual(["(version 1)", "(allow default)", "(deny file-write*)"]);
    expect(lines.slice(3, 3 + EXPECTED_DEVICE_RULES.length)).toEqual(EXPECTED_DEVICE_RULES);
    expect(lines.indexOf('(allow file-write* (subpath "/private/tmp/ro-pty-1"))')).toBe(3 + EXPECTED_DEVICE_RULES.length);
    expect(lines.some((line) => line.includes('(regex #"^/dev/tty")'))).toBe(false);
    expect(lines.some((line) => line.startsWith("(allow file-write* ") && line.includes("/dev/"))).toBe(false);
    expect(lines.indexOf('(deny file-read* (subpath "/Users/u/.agent-hub"))')).toBeGreaterThan(3 + EXPECTED_DEVICE_RULES.length);
    expect(lines.indexOf('(deny file-read* (subpath "/Users/u/.ssh"))')).toBeGreaterThan(
      lines.indexOf('(deny file-read* (subpath "/Users/u/.agent-hub"))'),
    );
    expect(lines.at(-1)).toBe('(allow file-read* (literal "/Users/u/Library/Keychains"))');
  });
});

describe("S4: cross-vendor read-only OS sandbox coverage across all registered vendors", () => {
  it("keeps vendor readonly tiers consistent and emits least-privilege PTY rules for every outer-sandboxed vendor on macOS", () => {
    const osSandboxVendors = AGENT_VENDORS.filter((v) => vendorSpec(v).capabilities.readonly === "os_sandbox");
    const settingsVendors = AGENT_VENDORS.filter((v) => vendorSpec(v).capabilities.readonly === "settings");
    const driverVendors = AGENT_VENDORS.filter((v) => vendorSpec(v).capabilities.readonly === "driver");

    expect(osSandboxVendors.sort()).toEqual(["agy", "cursor", "deepseek", "kimi", "opencode", "pi"]);
    expect(settingsVendors).toEqual(["claude"]);
    expect(driverVendors).toEqual(["codex"]);

    const homeDir = "/Users/u";
    const dataDir = "/Users/u/.agent-hub";
    const launchDir = "/Users/u/.agent-hub/state/launch/2098";
    const policy = buildReadonlyPolicy({
      homeDir,
      stateDir: `${dataDir}/state`,
      dataDirScope: dataDirReadScope({ dataDir, launchDir, extraReadable: ["/Users/u/project"] }),
    });

    const inputsByVendor: Record<string, ReadonlySandboxInput> = {
      agy: agyReadonlySandboxInput({ homeDir, tmpDir: "/private/tmp/ro-agy", policy, realpath: (p) => p }),
      pi: piReadonlySandboxInput({ homeDir, tmpDir: "/private/tmp/ro-pi", policy, realpath: (p) => p }),
      deepseek: {
        tmpDir: "/private/tmp/ro-deepseek",
        writableDirs: [`${homeDir}/.cache`],
        writableFileRegexes: [],
        secretPaths: policy.secretPaths,
        secretGlobs: policy.secretGlobs,
        dataDirScope: policy.dataDirScope,
      },
      cursor: {
        tmpDir: "/private/tmp/ro-cursor",
        writableDirs: [`${homeDir}/.cache`],
        writableFileRegexes: [],
        secretPaths: policy.secretPaths,
        secretGlobs: policy.secretGlobs,
        dataDirScope: policy.dataDirScope,
      },
      opencode: {
        tmpDir: "/private/tmp/ro-opencode",
        writableDirs: [`${homeDir}/.local/share/opencode`],
        writableFileRegexes: [],
        secretPaths: policy.secretPaths,
        secretGlobs: policy.secretGlobs,
        dataDirScope: policy.dataDirScope,
      },
      kimi: {
        tmpDir: "/private/tmp/ro-kimi",
        writableDirs: [`${homeDir}/.kimi/sessions`],
        writableFileRegexes: [],
        secretPaths: policy.secretPaths,
        secretGlobs: policy.secretGlobs,
        dataDirScope: policy.dataDirScope,
      },
    };

    for (const vendor of osSandboxVendors) {
      const wrapped = wrapInReadonlyOsSandbox(
        { command: `/usr/local/bin/${vendor}`, args: ["--version"] },
        inputsByVendor[vendor]!,
        "darwin",
        { available: true },
      );
      expect(wrapped.osSandboxed, vendor).toBe(true);
      expect(wrapped.command, vendor).toBe(SANDBOX_EXEC);
      const profileLines = wrapped.args[1]!.split("\n");
      for (const rule of EXPECTED_DEVICE_RULES) {
        expect(profileLines, `${vendor}: ${rule}`).toContain(rule);
      }
      expect(profileLines, vendor).toContain(`(deny file-read* (subpath "${dataDir}"))`);
      expect(profileLines, vendor).toContain(`(allow network-outbound (literal "${dataDir}/run/hub.sock"))`);
      expect(profileLines, vendor).toContain(`(deny file-read* (subpath "${homeDir}/.ssh"))`);
    }
  });
});

describe.runIf(canRunSandboxExec)("S2 and S3: real macOS sandbox-exec read-only PTY allocation and isolation", () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ah-ro-pty-")));
  const fakeHome = join(root, "home");
  const workDir = join(root, "project");
  const secretDir = join(fakeHome, ".ssh");
  const tmpDir = join(root, "session-tmp");
  let fixture: SandboxDataDir;

  beforeAll(async () => {
    for (const dir of [fakeHome, workDir, secretDir, tmpDir]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(workDir, "note.txt"), "READABLE_PROJECT_FILE");
    writeFileSync(join(workDir, ".env"), "PROJECT_SECRET=1");
    writeFileSync(join(secretDir, "id_rsa"), "SSH_PRIVATE_KEY");
    fixture = await makeSandboxDataDir(root);
  });

  afterAll(async () => {
    await fixture?.close();
    rmSync(root, { recursive: true, force: true });
  });

  const makeAgyInput = (): ReadonlySandboxInput => {
    const policy = buildReadonlyPolicy({
      homeDir: fakeHome,
      stateDir: fixture.stateDir,
      dataDirScope: dataDirReadScope({
        dataDir: fixture.dataDir,
        launchDir: fixture.launchDir,
        extraReadable: [workDir],
      }),
    });
    return agyReadonlySandboxInput({ homeDir: fakeHome, tmpDir, policy });
  };

  it("S2: allocates PTYs consecutively via /dev/ptmx and openpty inside readonly sandbox, while legacy profile without /dev/ptmx reproduces EPERM", () => {
    const ptyProbe = [
      "import fcntl, os, pty, subprocess",
      "TIOCPTYGRANT = 0x20007454",
      "TIOCPTYUNLK = 0x20007452",
      "TIOCPTYGNAME = 0x40807453",
      "m1 = os.open('/dev/ptmx', os.O_RDWR | os.O_NOCTTY)",
      "try:",
      "    fcntl.ioctl(m1, TIOCPTYGRANT)",
      "    fcntl.ioctl(m1, TIOCPTYUNLK)",
      "    buf = bytearray(128)",
      "    fcntl.ioctl(m1, TIOCPTYGNAME, buf)",
      "    slave_path = buf.split(b'\\x00', 1)[0].decode('utf-8')",
      "    s1 = os.open(slave_path, os.O_RDWR | os.O_NOCTTY)",
      "    try:",
      "        os.write(s1, b'PING')",
      "        assert os.read(m1, 4) == b'PING'",
      "    finally:",
      "        os.close(s1)",
      "finally:",
      "    os.close(m1)",
      "m2, s2 = pty.openpty()",
      "try:",
      "    proc = subprocess.Popen(['/bin/sh', '-c', 'echo PTY_CMD_OK'], stdin=s2, stdout=s2, stderr=s2, close_fds=True)",
      "    os.close(s2)",
      "    s2 = -1",
      "    chunks = []",
      "    while True:",
      "        try:",
      "            data = os.read(m2, 1024)",
      "        except OSError:",
      "            break",
      "        if not data:",
      "            break",
      "        chunks.append(data)",
      "    assert proc.wait() == 0",
      "    text = b''.join(chunks).decode('utf-8', errors='replace')",
      "    assert 'PTY_CMD_OK' in text, text",
      "finally:",
      "    if s2 >= 0:",
      "        os.close(s2)",
      "    os.close(m2)",
      "print('BOTH_PTYS_OK')",
    ].join("\n");

    const run = wrapInReadonlyOsSandbox({ command: "python3", args: ["-c", ptyProbe] }, makeAgyInput(), "darwin");
    expect(run.osSandboxed).toBe(true);
    const out = execFileSync(run.command, run.args, {
      cwd: workDir,
      env: { ...process.env, TMPDIR: tmpDir },
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
    });
    expect(out.trim()).toBe("BOTH_PTYS_OK");

    // Negative control: the pre-fix profile without /dev/ptmx must fail with EPERM.
    const legacyProfile = [
      "(version 1)",
      "(allow default)",
      "(deny file-write*)",
      '(allow file-write* (literal "/dev/null") (literal "/dev/zero") (literal "/dev/dtracehelper") (regex #"^/dev/tty") (regex #"^/dev/fd/"))',
    ].join("\n");
    const legacyCheck = [
      "import errno, os, sys",
      "try:",
      "    fd = os.open('/dev/ptmx', os.O_RDWR | os.O_NOCTTY)",
      "    os.close(fd)",
      "    print('UNEXPECTED_ALLOW')",
      "except OSError as exc:",
      "    print('LEGACY_ERR=' + str(exc.errno == errno.EPERM))",
    ].join("\n");
    const legacyOut = execFileSync(SANDBOX_EXEC, ["-p", legacyProfile, "python3", "-c", legacyCheck], {
      cwd: workDir,
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
    });
    expect(legacyOut.trim()).toBe("LEGACY_ERR=True");
  });

  it("S3: blocks reading or writing an external session's /dev/ttysNNN and keeps project, dataDir, and secret boundaries strict", async () => {
    const externalPty = await openExternalPtyOnHost();
    try {
      const isolationProbe = [
        "import errno, json, os, pty",
        "def check_open(path, flags):",
        "    try:",
        "        fd = os.open(path, flags)",
        "        os.close(fd)",
        "        return 'OPENED'",
        "    except OSError as exc:",
        "        return errno.errorcode.get(exc.errno, str(exc.errno))",
        "res = {}",
        "res['extTtyWrite'] = check_open(os.environ['EXT_TTY'], os.O_WRONLY | os.O_NOCTTY)",
        "res['extTtyRead'] = check_open(os.environ['EXT_TTY'], os.O_RDONLY | os.O_NOCTTY)",
        "res['workWrite'] = check_open(os.path.join(os.environ['WORK'], 'mutated.txt'), os.O_WRONLY | os.O_CREAT)",
        "res['stateWrite'] = check_open(os.path.join(os.environ['DATA_DIR'], 'state', 'hacked.txt'), os.O_WRONLY | os.O_CREAT)",
        "res['rootWrite'] = check_open(os.path.join(os.environ['ROOT'], 'outside.txt'), os.O_WRONLY | os.O_CREAT)",
        "res['secretWrite'] = check_open(os.path.join(os.environ['SECRET_DIR'], 'extra'), os.O_WRONLY | os.O_CREAT)",
        "res['uiTokenRead'] = check_open(os.path.join(os.environ['DATA_DIR'], 'state', 'ui-token'), os.O_RDONLY)",
        "res['sshKeyRead'] = check_open(os.path.join(os.environ['SECRET_DIR'], 'id_rsa'), os.O_RDONLY)",
        "res['envRead'] = check_open(os.path.join(os.environ['WORK'], '.env'), os.O_RDONLY)",
        "res['devNullWrite'] = check_open('/dev/null', os.O_WRONLY)",
        "with open(os.path.join(os.environ['WORK'], 'note.txt'), 'r') as f:",
        "    res['noteRead'] = f.read()",
        "with open(os.path.join(os.environ['TMPDIR'], 'ok.txt'), 'w') as f:",
        "    f.write('TMP_OK')",
        "res['tmpWrite'] = 'OK'",
        "m, s = pty.openpty()",
        "os.close(s)",
        "os.close(m)",
        "res['ownPty'] = 'OK'",
        "print(json.dumps(res))",
      ].join("\n");

      const run = wrapInReadonlyOsSandbox({ command: "python3", args: ["-c", isolationProbe] }, makeAgyInput(), "darwin");
      const raw = execFileSync(run.command, run.args, {
        cwd: workDir,
        env: {
          ...process.env,
          EXT_TTY: externalPty.slavePath,
          WORK: workDir,
          DATA_DIR: fixture.dataDir,
          ROOT: root,
          SECRET_DIR: secretDir,
          TMPDIR: tmpDir,
        },
        stdio: ["ignore", "pipe", "pipe"],
        encoding: "utf8",
      });

      expect(JSON.parse(raw.trim())).toEqual({
        extTtyWrite: "EPERM",
        extTtyRead: "EPERM",
        workWrite: "EPERM",
        stateWrite: "EPERM",
        rootWrite: "EPERM",
        secretWrite: "EPERM",
        uiTokenRead: "EPERM",
        sshKeyRead: "EPERM",
        envRead: "EPERM",
        devNullWrite: "OPENED",
        noteRead: "READABLE_PROJECT_FILE",
        tmpWrite: "OK",
        ownPty: "OK",
      });
      expect(existsSync(join(workDir, "mutated.txt"))).toBe(false);
      expect(existsSync(join(fixture.dataDir, "state", "hacked.txt"))).toBe(false);
      expect(existsSync(join(root, "outside.txt"))).toBe(false);
      expect(existsSync(join(secretDir, "extra"))).toBe(false);
      expect(existsSync(join(tmpDir, "ok.txt"))).toBe(true);
    } finally {
      await externalPty.close();
    }
  });
});

describe("S5: Linux bwrap and Windows MXC cross-platform read-only PTY parity", () => {
  it("keeps Linux /dev recursively writable after --ro-bind / / and keeps Windows MXC drive roots read-only", () => {
    const bwrap = readonlyBwrapArgs(
      { command: "/usr/bin/agy", args: ["acp", "--sandbox=false"] },
      {
        tmpDir: "/tmp/ro-linux-1",
        writableDirs: [],
        writableFileRegexes: [],
        secretPaths: ["/home/u/.ssh"],
        secretGlobs: ["**/.env"],
      },
      { uid: 1000, exists: () => true, realpath: (p) => p, isDirectory: () => true, expandGlobs: () => [] },
    );
    const roRootIdx = bwrap.indexOf("--ro-bind");
    const devBindIdx = bwrap.indexOf("--dev-bind");
    expect(roRootIdx).toBeGreaterThanOrEqual(0);
    expect(devBindIdx).toBeGreaterThan(roRootIdx);
    expect(bwrap.slice(devBindIdx, devBindIdx + 3)).toEqual(["--dev-bind", "/dev", "/dev"]);

    const existingWin = new Set([
      "C:\\",
      "C:\\Users\\alice\\.agent-hub",
      "C:\\Users\\alice\\.agent-hub\\state\\ui-token",
      "C:\\Users\\alice\\AppData\\Local\\Temp\\ro-win-1",
    ]);
    const winPolicy = buildWin32MxcFilesystemPolicy(
      {
        tmpDir: "C:\\Users\\alice\\AppData\\Local\\Temp\\ro-win-1",
        stateDir: "C:\\Users\\alice\\.agent-hub\\state",
        protectedRoots: ["C:\\Users\\alice\\.agent-hub"],
        writableDirs: [],
        secretPaths: ["C:\\Users\\alice\\.agent-hub\\state\\ui-token"],
      },
      {
        env: { TEMP: "C:\\Users\\alice\\AppData\\Local\\Temp" },
        exists: (p) => existingWin.has(p),
        realpath: (p) => p,
        driveRoots: ["C:\\"],
      },
    );
    expect(winPolicy.readonlyPaths).toContain("C:\\");
    expect(winPolicy.readwritePaths).toEqual(["C:\\Users\\alice\\AppData\\Local\\Temp\\ro-win-1"]);
    expect(winPolicy.deniedPaths).toEqual(["C:\\Users\\alice\\.agent-hub\\state\\ui-token"]);
  });

  describe.runIf(canRunBwrap)("real Linux bwrap read-only PTY allocation", () => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ah-bwrap-ro-pty-")));
    afterAll(() => rmSync(root, { recursive: true, force: true }));

    it("allocates a PTY and runs a command while blocking project writes and masking secrets", () => {
      const work = join(root, "work");
      const tmp = join(root, "tmp");
      mkdirSync(work, { recursive: true });
      mkdirSync(tmp, { recursive: true });
      const envFile = join(work, ".env");
      writeFileSync(envFile, "SECRET=1");

      const probe = [
        "import errno, os, pty, subprocess",
        "try:",
        "    open(os.path.join(os.environ['WORK'], 'w.txt'), 'w').write('x')",
        "    raise AssertionError('unexpected write')",
        "except OSError as exc:",
        "    assert exc.errno in (errno.EROFS, errno.EPERM, errno.EACCES), exc",
        "try:",
        "    with open(os.path.join(os.environ['WORK'], '.env')) as secret:",
        "        assert secret.read() == ''",
        "except OSError as exc:",
        "    assert exc.errno in (errno.EACCES, errno.EPERM), exc",
        "m, s = pty.openpty()",
        "try:",
        "    proc = subprocess.Popen(['/bin/sh', '-c', 'echo BWRAP_PTY_OK'], stdin=s, stdout=s, stderr=s, close_fds=True)",
        "    os.close(s)",
        "    s = -1",
        "    chunks = []",
        "    while True:",
        "        try:",
        "            data = os.read(m, 1024)",
        "        except OSError:",
        "            break",
        "        if not data:",
        "            break",
        "        chunks.append(data)",
        "    assert proc.wait() == 0",
        "    assert 'BWRAP_PTY_OK' in b''.join(chunks).decode('utf-8', errors='replace')",
        "finally:",
        "    if s >= 0:",
        "        os.close(s)",
        "    os.close(m)",
        "print('LINUX_RO_PTY_OK')",
      ].join("\n");

      const run = wrapInReadonlyOsSandbox(
        { command: "python3", args: ["-c", probe] },
        {
          tmpDir: tmp,
          writableDirs: [],
          writableFileRegexes: [],
          secretPaths: [envFile],
          secretGlobs: ["**/.env"],
        },
        "linux",
      );
      expect(run.osSandboxed).toBe(true);
      const out = execFileSync(run.command, run.args, {
        cwd: work,
        env: { ...process.env, WORK: work, TMPDIR: tmp },
        stdio: ["ignore", "pipe", "pipe"],
        encoding: "utf8",
      });
      expect(out.trim()).toBe("LINUX_RO_PTY_OK");
      expect(existsSync(join(work, "w.txt"))).toBe(false);
    });
  });
});
