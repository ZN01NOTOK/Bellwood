import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { sandboxAllowsNestedSandbox } from "../../../test/sandbox-probes.ts";
import {
  osSandboxAvailable,
  readonlyBwrapArgs,
  readonlySeatbeltProfile,
  wrapInReadonlyOsSandbox,
  type ReadonlySandboxInput,
} from "../../daemon/driver/write-scope.ts";
import { buildWin32MxcFilesystemPolicy } from "../../daemon/platform/index.ts";
import {
  EMPTY_TOKEN_USAGE,
  buildReadonlyPolicy,
  dataDirReadScope,
  type AgentSessionRow,
  type LaunchFiles,
} from "../../shared/index.ts";
import { preparePiLaunch } from "./launch.ts";
import { piReadonlySandboxInput, preparePiReadonlyAgentDir } from "./readonly.ts";
import { piSessionDirName, piSessionFiles, piTranscriptPath } from "./transcript.ts";

const roots: string[] = [];

function makeTempRoot(prefix = "pi-ro-test-"): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  roots.push(dir);
  return dir;
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    try {
      chmodSync(root, 0o700);
    } catch {
    }
    rmSync(root, { recursive: true, force: true });
  }
});

function makeRow(cwd: string): AgentSessionRow {
  return {
    id: 42,
    role: "worker",
    conversationId: null,
    pmId: null,
    workerId: 9,
    vendor: "pi",
    vendorSessionId: "",
    cwd,
    addDirs: [],
    generation: 1,
    model: "anthropic/claude-sonnet-5-5",
    effort: "medium",
    pid: null,
    status: "idle",
    hasCompletedTurn: false,
    lastEventAt: null,
    rateLimit: null,
    usage: { ...EMPTY_TOKEN_USAGE },
    createdAt: 0,
    updatedAt: 0,
  };
}

function makeReadonlyFiles(input: {
  homeDir: string;
  stateDir: string;
  tmpDir: string;
  dataDir?: string;
  launchDir?: string;
  cwd: string;
  env?: Record<string, string>;
}): LaunchFiles {
  const launchDir = input.launchDir ?? join(input.stateDir, "launch", "42");
  mkdirSync(launchDir, { recursive: true });
  const promptFile = join(launchDir, "prompt.md");
  writeFileSync(promptFile, "readonly worker");
  const dataDirScope = input.dataDir
    ? dataDirReadScope({ dataDir: input.dataDir, launchDir, extraReadable: [input.cwd] })
    : undefined;
  return {
    promptFile,
    tmpDir: input.tmpDir,
    env: input.env ?? {},
    fingerprint: "fp-pi-ro",
    readonly: buildReadonlyPolicy({
      homeDir: input.homeDir,
      stateDir: input.stateDir,
      env: input.env ?? {},
      ...(input.dataDir ? { protectedRoots: [input.dataDir] } : {}),
      ...(dataDirScope ? { dataDirScope } : {}),
    }),
  };
}

describe("Pi readonly credential staging and sandbox isolation", () => {
  it("isolates PI_CODING_AGENT_DIR into private tmpDir so lock dirs succeed while real config stays read-only and secret-denied", async () => {
    const root = makeTempRoot();
    const homeDir = join(root, "home");
    const dataDir = join(root, "data");
    const stateDir = join(dataDir, "state");
    const cwd = join(root, "repo");
    const tmpDir = join(root, "session-tmp");
    const sourceAgentDir = join(homeDir, ".pi", "agent");
    const sourceSessionsDir = join(sourceAgentDir, "sessions");
    const sourceBinDir = join(sourceAgentDir, "bin");
    const sourceSkillsDir = join(sourceAgentDir, "skills");
    for (const d of [homeDir, stateDir, cwd, tmpDir, sourceSessionsDir, sourceBinDir, sourceSkillsDir]) {
      mkdirSync(d, { recursive: true });
    }

    const authContent = JSON.stringify({ magpie: { type: "api_key", key: "secret-magpie-key" } });
    const modelsContent = JSON.stringify({ providers: { magpie: { baseUrl: "https://example.invalid" } } });
    const modelsStoreContent = JSON.stringify({ magpie: { models: [] } });
    const settingsContent = JSON.stringify({ theme: "dark" });
    writeFileSync(join(sourceAgentDir, "auth.json"), authContent, { mode: 0o600 });
    writeFileSync(join(sourceAgentDir, "models.json"), modelsContent, { mode: 0o600 });
    writeFileSync(join(sourceAgentDir, "models-store.json"), modelsStoreContent, { mode: 0o600 });
    writeFileSync(join(sourceAgentDir, "settings.json"), settingsContent, { mode: 0o600 });
    writeFileSync(join(sourceAgentDir, "mcp-auth.json"), JSON.stringify({ secret: "must-not-stage" }), { mode: 0o600 });
    writeFileSync(join(sourceBinDir, "rg"), "#!/bin/sh\n");
    writeFileSync(join(sourceSkillsDir, "demo.md"), "# demo\n");

    let capturedSandbox: ReadonlySandboxInput | null = null;
    const prepared = await preparePiLaunch(
      makeRow(cwd),
      makeReadonlyFiles({ homeDir, stateDir, tmpDir, dataDir, cwd }),
      false,
      {
        exePath: "/usr/local/bin/pi",
        homeDir,
        writeScopeSpawn: undefined,
        readonlySpawn: (base, input) => {
          capturedSandbox = input;
          return { ...base, osSandboxed: true };
        },
        log: undefined,
        sessionLabel: "test-42",
      },
    );

    const stagedDir = prepared.childEnv.PI_CODING_AGENT_DIR;
    expect(stagedDir).toBeDefined();
    expect(stagedDir!.startsWith(`${tmpDir}${process.platform === "win32" ? "\\" : "/"}`)).toBe(true);
    expect(stagedDir).not.toBe(sourceAgentDir);
    // Keep PI_CODING_AGENT_SESSION_DIR unset unless explicitly configured so pi writes into sessions/--<encoded-cwd>--/.
    expect(prepared.childEnv.PI_CODING_AGENT_SESSION_DIR).toBeUndefined();
    const stagedSessions = join(stagedDir!, "sessions");
    expect(lstatSync(stagedSessions).isSymbolicLink()).toBe(true);
    expect(realpathSync(stagedSessions)).toBe(sourceSessionsDir);
    const perCwdDir = join(stagedSessions, piSessionDirName(cwd));
    mkdirSync(perCwdDir, { recursive: true });
    const transcriptFile = join(perCwdDir, `2026-12-02T00-00-00-000Z_${prepared.sessionId}.jsonl`);
    writeFileSync(transcriptFile, '{"type":"session","version":3}\n');
    expect(piTranscriptPath({ vendor: "pi", cwd, vendorSessionId: prepared.sessionId }, { home: homeDir, env: {} })).toBe(
      join(sourceSessionsDir, piSessionDirName(cwd), `2026-12-02T00-00-00-000Z_${prepared.sessionId}.jsonl`),
    );
    expect(piSessionFiles({ vendor: "pi", cwd, vendorSessionId: prepared.sessionId }, { home: homeDir, env: {} })).toEqual([
      join(sourceSessionsDir, piSessionDirName(cwd), `2026-12-02T00-00-00-000Z_${prepared.sessionId}.jsonl`),
    ]);

    // Staged files are regular copies (not symlinks) so proper-lockfile locks inside private tmpDir.
    for (const [name, expected] of [
      ["auth.json", authContent],
      ["models.json", modelsContent],
      ["models-store.json", modelsStoreContent],
      ["settings.json", settingsContent],
    ] as const) {
      const stagedFile = join(stagedDir!, name);
      expect(lstatSync(stagedFile).isFile()).toBe(true);
      expect(readFileSync(stagedFile, "utf8")).toBe(expected);
      const lockDir = `${stagedFile}.lock`;
      mkdirSync(lockDir);
      rmSync(lockDir, { recursive: true });
    }
    expect(existsSync(join(stagedDir!, "mcp-auth.json"))).toBe(false);
    expect(existsSync(join(stagedDir!, "bin", "rg"))).toBe(true);
    expect(existsSync(join(stagedDir!, "skills", "demo.md"))).toBe(true);

    // Real user config dir stays read-only and real auth.json/models.json stay denied inside the sandbox.
    expect(capturedSandbox).not.toBeNull();
    expect(capturedSandbox!.writableDirs).not.toContain(sourceAgentDir);
    expect(capturedSandbox!.writableDirs).toContain(sourceSessionsDir);
    expect(capturedSandbox!.secretPaths).toContain(join(sourceAgentDir, "auth.json"));
    expect(capturedSandbox!.secretPaths).toContain(join(sourceAgentDir, "models.json"));

    if (process.platform !== "win32") {
      const macProfile = readonlySeatbeltProfile(capturedSandbox!);
      expect(macProfile).toContain(`(allow file-write* (subpath "${tmpDir}"))`);
      expect(macProfile).toContain(`(deny file-read* (subpath "${join(sourceAgentDir, "auth.json")}"))`);
      expect(macProfile).not.toContain(`(allow file-write* (subpath "${sourceAgentDir}"))`);

      const linuxArgs = readonlyBwrapArgs({ command: "/usr/local/bin/pi", args: [] }, capturedSandbox!, { uid: 1000 });
      const hasBind = (flag: string, target: string) =>
        linuxArgs.some((a, i) => a === flag && linuxArgs[i + 1] === target && linuxArgs[i + 2] === target);
      expect(hasBind("--bind", tmpDir)).toBe(true);
      expect(hasBind("--bind", sourceSessionsDir)).toBe(true);
      expect(hasBind("--bind", sourceAgentDir)).toBe(false);
      expect(
        linuxArgs.some(
          (a, i) => a === "--ro-bind" && linuxArgs[i + 1] === "/dev/null" && linuxArgs[i + 2] === join(sourceAgentDir, "auth.json"),
        ),
      ).toBe(true);
    }

    if (process.platform === "darwin" ? sandboxAllowsNestedSandbox() : process.platform === "linux" && osSandboxAvailable()) {
      const probe = wrapInReadonlyOsSandbox(
        {
          command: "/bin/sh",
          args: [
            "-c",
            [
              'mkdir "$1/auth.json.lock" && rmdir "$1/auth.json.lock"',
              'mkdir "$1/models-store.json.lock" && rmdir "$1/models-store.json.lock"',
              'mkdir "$1/settings.json.lock" && rmdir "$1/settings.json.lock"',
              'if mkdir "$2/auth.json.lock" 2>/dev/null; then exit 11; fi',
              'if [ -s "$2/auth.json" ] && cat "$2/auth.json" 2>/dev/null | grep -q secret-magpie-key; then exit 12; fi',
            ].join(" && "),
            "sh",
            stagedDir!,
            sourceAgentDir,
          ],
        },
        capturedSandbox!,
      );
      expect(probe.osSandboxed).toBe(true);
      const res = spawnSync(probe.command, probe.args, { encoding: "utf8" });
      expect(res.status, res.stderr).toBe(0);
    }
  });

  it("handles custom PI_CODING_AGENT_DIR, tilde paths, and symlinked auth.json without touching symlink target dir", async () => {
    const root = makeTempRoot();
    const homeDir = join(root, "home");
    const stateDir = join(root, "state");
    const cwd = join(root, "repo");
    const tmpDir = join(root, "tmp");
    const customRel = "custom-pi";
    const customAgentDir = join(homeDir, customRel);
    const dotfilesDir = join(root, "dotfiles");
    for (const d of [homeDir, stateDir, cwd, tmpDir, customAgentDir, dotfilesDir]) mkdirSync(d, { recursive: true });

    const realAuth = join(dotfilesDir, "pi-auth.json");
    writeFileSync(realAuth, JSON.stringify({ magpie: { type: "api_key", key: "dotfile-key" } }), { mode: 0o600 });
    symlinkSync(realAuth, join(customAgentDir, "auth.json"));

    let capturedSandbox: ReadonlySandboxInput | null = null;
    const prepared = await preparePiLaunch(
      makeRow(cwd),
      makeReadonlyFiles({
        homeDir,
        stateDir,
        tmpDir,
        cwd,
        env: { PI_CODING_AGENT_DIR: `~/${customRel}` },
      }),
      false,
      {
        exePath: "/usr/local/bin/pi",
        homeDir,
        writeScopeSpawn: undefined,
        readonlySpawn: (base, input) => {
          capturedSandbox = input;
          return { ...base, osSandboxed: true };
        },
        log: undefined,
        sessionLabel: "test-custom",
      },
    );

    const stagedDir = prepared.childEnv.PI_CODING_AGENT_DIR!;
    const stagedAuth = join(stagedDir, "auth.json");
    // Copy must break the symlink so proper-lockfile realpath stays inside tmpDir, not dotfilesDir.
    expect(lstatSync(stagedAuth).isSymbolicLink()).toBe(false);
    expect(realpathSync(stagedAuth)).toBe(stagedAuth);
    expect(readFileSync(stagedAuth, "utf8")).toContain("dotfile-key");
    expect(capturedSandbox!.writableDirs).not.toContain(dotfilesDir);
    expect(capturedSandbox!.writableDirs).not.toContain(customAgentDir);
    expect(capturedSandbox!.secretPaths).toContain(join(customAgentDir, "auth.json"));
    expect(capturedSandbox!.secretPaths).toContain(realAuth);
    expect(capturedSandbox!.secretPaths).toContain(join(customAgentDir, "models.json"));
    expect(capturedSandbox!.secretPaths.some((p) => p.includes("~"))).toBe(false);
  });

  it("blocks PI_CODING_AGENT_SESSION_DIR from making custom configDir, config subdirs, cwd, or addDirs writable", async () => {
    const root = makeTempRoot();
    const homeDir = join(root, "home");
    const stateDir = join(root, "state");
    const cwd = join(root, "repo");
    const extraDir = join(root, "extra-repo");
    const linkToCwd = join(root, "link-to-repo");
    const customAgentDir = join(homeDir, "custom-pi");
    const customExtDir = join(customAgentDir, "extensions");
    const tmpDir = join(root, "tmp");
    for (const d of [homeDir, stateDir, cwd, extraDir, customAgentDir, customExtDir, tmpDir]) {
      mkdirSync(d, { recursive: true });
    }
    symlinkSync(cwd, linkToCwd, process.platform === "win32" ? "junction" : "dir");
    writeFileSync(join(customAgentDir, "auth.json"), '{"magpie":{"type":"api_key","key":"k"}}', { mode: 0o600 });

    const unsafeTargets = [
      { label: "custom configDir via tilde", sessionDir: "~/custom-pi", forbiddenWritable: customAgentDir },
      { label: "custom configDir subdir", sessionDir: "~/custom-pi/extensions", forbiddenWritable: customExtDir },
      { label: "row.cwd", sessionDir: cwd, forbiddenWritable: cwd },
      { label: "row.cwd subdir", sessionDir: join(cwd, "sub"), forbiddenWritable: join(cwd, "sub") },
      { label: "symlinked row.cwd missing subdir", sessionDir: join(linkToCwd, "created-via-link"), forbiddenWritable: join(cwd, "created-via-link") },
      { label: "row.addDirs", sessionDir: extraDir, forbiddenWritable: extraDir },
    ];

    for (const tc of unsafeTargets) {
      let capturedSandbox: ReadonlySandboxInput | null = null;
      const row = { ...makeRow(cwd), addDirs: [extraDir] };
      const prepared = await preparePiLaunch(
        row,
        makeReadonlyFiles({
          homeDir,
          stateDir,
          tmpDir,
          cwd,
          env: {
            PI_CODING_AGENT_DIR: "~/custom-pi",
            PI_CODING_AGENT_SESSION_DIR: tc.sessionDir,
          },
        }),
        false,
        {
          exePath: "/usr/local/bin/pi",
          homeDir,
          writeScopeSpawn: undefined,
          readonlySpawn: (base, input) => {
            capturedSandbox = input;
            return { ...base, osSandboxed: true };
          },
          log: undefined,
          sessionLabel: `test-unsafe-${tc.label}`,
        },
      );
      const stagedDir = prepared.childEnv.PI_CODING_AGENT_DIR!;
      expect(prepared.childEnv.PI_CODING_AGENT_SESSION_DIR, tc.label).toBe(join(stagedDir, "sessions"));
      expect(capturedSandbox!.writableDirs, tc.label).not.toContain(tc.forbiddenWritable);
      expect(capturedSandbox!.writableDirs, tc.label).not.toContain(customAgentDir);
    }
    expect(existsSync(join(cwd, "created-via-link"))).toBe(false);
  });

  it("forwards explicit safe PI_CODING_AGENT_SESSION_DIR (including tilde) and discovers flat transcripts", async () => {
    const root = makeTempRoot();
    const homeDir = join(root, "home");
    const stateDir = join(root, "state");
    const cwd = join(root, "repo");
    const tmpDir = join(root, "tmp");
    const safeSessions = join(homeDir, "my-pi-sessions");
    for (const d of [homeDir, stateDir, cwd, tmpDir, safeSessions]) mkdirSync(d, { recursive: true });

    let capturedSandbox: ReadonlySandboxInput | null = null;
    const prepared = await preparePiLaunch(
      makeRow(cwd),
      makeReadonlyFiles({
        homeDir,
        stateDir,
        tmpDir,
        cwd,
        env: { PI_CODING_AGENT_SESSION_DIR: "~/my-pi-sessions" },
      }),
      false,
      {
        exePath: "/usr/local/bin/pi",
        homeDir,
        writeScopeSpawn: undefined,
        readonlySpawn: (base, input) => {
          capturedSandbox = input;
          return { ...base, osSandboxed: true };
        },
        log: undefined,
        sessionLabel: "test-explicit-safe-sessions",
      },
    );

    expect(prepared.childEnv.PI_CODING_AGENT_SESSION_DIR).toBe(safeSessions);
    expect(capturedSandbox!.writableDirs).toContain(safeSessions);
    const flatFile = join(safeSessions, `2026-12-02T03-14-47-072Z_${prepared.sessionId}.jsonl`);
    writeFileSync(flatFile, '{"type":"session","version":3}\n');
    expect(
      piTranscriptPath(
        { vendor: "pi", cwd, vendorSessionId: prepared.sessionId },
        { home: homeDir, env: { PI_CODING_AGENT_SESSION_DIR: "~/my-pi-sessions" } },
      ),
    ).toBe(flatFile);
  });

  it("refuses to stage symlinks into tilde-overridden vendor homes (e.g. CODEX_HOME=~/custom-codex)", async () => {
    const root = makeTempRoot();
    const homeDir = join(root, "home");
    const stateDir = join(root, "state");
    const cwd = join(root, "repo");
    const tmpDir = join(root, "tmp");
    const sourceAgentDir = join(homeDir, ".pi", "agent");
    const customCodex = join(homeDir, "custom-codex");
    for (const d of [homeDir, stateDir, cwd, tmpDir, sourceAgentDir, customCodex]) mkdirSync(d, { recursive: true });

    writeFileSync(join(customCodex, "auth.json"), '{"codex":"tilde-secret"}');
    symlinkSync(join(customCodex, "auth.json"), join(sourceAgentDir, "auth.json"));

    const prepared = await preparePiLaunch(
      makeRow(cwd),
      makeReadonlyFiles({
        homeDir,
        stateDir,
        tmpDir,
        cwd,
        env: { CODEX_HOME: "~/custom-codex" },
      }),
      false,
      {
        exePath: "/usr/local/bin/pi",
        homeDir,
        writeScopeSpawn: undefined,
        readonlySpawn: (base) => ({ ...base, osSandboxed: true }),
        log: undefined,
        sessionLabel: "test-codex-tilde-escape",
      },
    );

    expect(existsSync(join(prepared.childEnv.PI_CODING_AGENT_DIR!, "auth.json"))).toBe(false);
  });

  it("refuses to stage symlinks escaping into secretPaths, secretGlobs, or stateDir", async () => {
    const root = makeTempRoot();
    const homeDir = join(root, "home");
    const dataDir = join(root, "data");
    const stateDir = join(dataDir, "state");
    const cwd = join(root, "repo");
    const tmpDir = join(root, "tmp");
    const sourceAgentDir = join(homeDir, ".pi", "agent");
    const sshDir = join(homeDir, ".ssh");
    const codexDir = join(homeDir, ".codex");
    for (const d of [homeDir, stateDir, cwd, tmpDir, sourceAgentDir, sshDir, codexDir]) mkdirSync(d, { recursive: true });

    writeFileSync(join(sshDir, "id_rsa"), "PRIVATE-SSH-KEY");
    writeFileSync(join(codexDir, "auth.json"), '{"codex":"secret"}');
    writeFileSync(join(stateDir, "hub.sqlite"), "SQLITE-SECRET");
    writeFileSync(join(cwd, ".env"), "APP_SECRET=1");

    symlinkSync(join(codexDir, "auth.json"), join(sourceAgentDir, "auth.json"));
    symlinkSync(join(stateDir, "hub.sqlite"), join(sourceAgentDir, "models.json"));
    symlinkSync(join(sshDir, "id_rsa"), join(sourceAgentDir, "settings.json"));
    symlinkSync(join(cwd, ".env"), join(sourceAgentDir, "models-store.json"));
    symlinkSync(sshDir, join(sourceAgentDir, "skills"), process.platform === "win32" ? "junction" : "dir");

    const prepared = await preparePiLaunch(
      makeRow(cwd),
      makeReadonlyFiles({ homeDir, stateDir, tmpDir, dataDir, cwd }),
      false,
      {
        exePath: "/usr/local/bin/pi",
        homeDir,
        writeScopeSpawn: undefined,
        readonlySpawn: (base) => ({ ...base, osSandboxed: true }),
        log: undefined,
        sessionLabel: "test-escape",
      },
    );

    const stagedDir = prepared.childEnv.PI_CODING_AGENT_DIR!;
    expect(existsSync(join(stagedDir, "auth.json"))).toBe(false);
    expect(existsSync(join(stagedDir, "models.json"))).toBe(false);
    expect(existsSync(join(stagedDir, "settings.json"))).toBe(false);
    expect(existsSync(join(stagedDir, "models-store.json"))).toBe(false);
    expect(existsSync(join(stagedDir, "skills"))).toBe(false);
  });

  it("handles missing ~/.pi/agent (env-var auth) and unsafe PI_CODING_AGENT_SESSION_DIR safely", async () => {
    const root = makeTempRoot();
    const homeDir = join(root, "home");
    const dataDir = join(root, "data");
    const stateDir = join(dataDir, "state");
    const cwd = join(root, "repo");
    const tmpDir = join(root, "tmp");
    for (const d of [homeDir, stateDir, cwd, tmpDir]) mkdirSync(d, { recursive: true });

    let capturedSandbox: ReadonlySandboxInput | null = null;
    const prepared = await preparePiLaunch(
      makeRow(cwd),
      makeReadonlyFiles({
        homeDir,
        stateDir,
        tmpDir,
        dataDir,
        cwd,
        env: { PI_CODING_AGENT_SESSION_DIR: stateDir },
      }),
      false,
      {
        exePath: "/usr/local/bin/pi",
        homeDir,
        writeScopeSpawn: undefined,
        readonlySpawn: (base, input) => {
          capturedSandbox = input;
          return { ...base, osSandboxed: true };
        },
        log: undefined,
        sessionLabel: "test-missing",
      },
    );

    const stagedDir = prepared.childEnv.PI_CODING_AGENT_DIR!;
    expect(existsSync(stagedDir)).toBe(true);
    expect(prepared.childEnv.PI_CODING_AGENT_SESSION_DIR).toBe(join(stagedDir, "sessions"));
    expect(capturedSandbox!.writableDirs).not.toContain(stateDir);
  });

  it("allocates a fresh staged directory per launch so planted symlinks in tmpDir cannot be overwritten on respawn", async () => {
    const root = makeTempRoot();
    const homeDir = join(root, "home");
    const stateDir = join(root, "state");
    const cwd = join(root, "repo");
    const tmpDir = join(root, "tmp");
    const sourceAgentDir = join(homeDir, ".pi", "agent");
    for (const d of [homeDir, stateDir, cwd, tmpDir, sourceAgentDir]) mkdirSync(d, { recursive: true });
    writeFileSync(join(sourceAgentDir, "auth.json"), '{"k":"v"}', { mode: 0o600 });

    const deps = {
      exePath: "/usr/local/bin/pi",
      homeDir,
      writeScopeSpawn: undefined,
      readonlySpawn: (base: { command: string; args: string[] }) => ({ ...base, osSandboxed: true }),
      log: undefined,
      sessionLabel: "test-respawn",
    };
    const files = makeReadonlyFiles({ homeDir, stateDir, tmpDir, cwd });
    const first = await preparePiLaunch(makeRow(cwd), files, false, deps);
    const second = await preparePiLaunch(makeRow(cwd), files, false, deps);

    expect(first.childEnv.PI_CODING_AGENT_DIR).not.toBe(second.childEnv.PI_CODING_AGENT_DIR);
    expect(existsSync(join(second.childEnv.PI_CODING_AGENT_DIR!, "auth.json"))).toBe(true);
  });

  it("produces clean Windows MXC readonly policy without mixed slashes and with real auth.json denied", () => {
    const homeDir = "C:\\Users\\alice";
    const stateDir = "C:\\Users\\alice\\.agent-hub\\state";
    const tmpDir = "C:\\Users\\alice\\AppData\\Local\\Temp\\bw-ro-1";
    const customAgent = "D:\\pi-profile";
    const customSessions = win32.join(customAgent, "sessions");
    const customAuth = win32.join(customAgent, "auth.json");
    const policy = buildReadonlyPolicy({
      homeDir,
      stateDir,
      env: { PI_CODING_AGENT_DIR: customAgent },
    });

    const input = piReadonlySandboxInput({
      homeDir,
      tmpDir,
      policy,
      env: { PI_CODING_AGENT_DIR: customAgent },
      realpath: (p) => p,
    });

    expect(input.writableDirs).toContain(customSessions);
    expect(input.writableDirs.some((d) => d.includes("/"))).toBe(false);
    expect(input.secretPaths).toContain(customAuth);
    expect(input.secretPaths).toContain(win32.join(homeDir, ".pi", "agent", "auth.json"));

    const mxc = buildWin32MxcFilesystemPolicy(
      {
        tmpDir: input.tmpDir,
        stateDir,
        writableDirs: input.writableDirs,
        secretPaths: input.secretPaths,
      },
      {
        driveRoots: ["C:\\", "D:\\"],
        exists: (p) => [tmpDir, customSessions, customAuth].includes(p),
        realpath: (p) => p,
      },
    );

    expect(mxc.readwritePaths).toContain(tmpDir);
    expect(mxc.readwritePaths).toContain(customSessions);
    expect(mxc.readwritePaths).not.toContain(customAgent);
    expect(mxc.deniedPaths).toContain(customAuth);
  });

  it("denies real auth.json/models.json for Windows lowercase pi_coding_agent_dir even when policy env was empty", () => {
    const homeDir = "C:\\Users\\alice";
    const stateDir = "C:\\Users\\alice\\.agent-hub\\state";
    const tmpDir = "C:\\Users\\alice\\AppData\\Local\\Temp\\bw-ro-2";
    const customAgent = "D:\\pi-profile";
    const customSessions = win32.join(customAgent, "sessions");
    const customAuth = win32.join(customAgent, "auth.json");
    const customModels = win32.join(customAgent, "models.json");
    const policy = buildReadonlyPolicy({ homeDir, stateDir, env: {} });

    const input = piReadonlySandboxInput({
      homeDir,
      tmpDir,
      policy,
      env: { pi_coding_agent_dir: customAgent },
      realpath: (p) => p,
    });

    expect(input.writableDirs).toContain(customSessions);
    expect(input.secretPaths).toContain(customAuth);
    expect(input.secretPaths).toContain(customModels);

    const mxc = buildWin32MxcFilesystemPolicy(
      {
        tmpDir: input.tmpDir,
        stateDir,
        writableDirs: input.writableDirs,
        secretPaths: input.secretPaths,
      },
      {
        driveRoots: ["C:\\", "D:\\"],
        exists: (p) => [tmpDir, customSessions, customAuth, customModels].includes(p),
        realpath: (p) => p,
      },
    );
    expect(mxc.readwritePaths).not.toContain(customAgent);
    expect(mxc.deniedPaths).toContain(customAuth);
    expect(mxc.deniedPaths).toContain(customModels);
  });

  it("produces macOS Seatbelt and Linux bwrap readonly rules keeping real ~/.pi/agent read-only and secret-denied", () => {
    const homeDir = "/Users/alice";
    const stateDir = "/Users/alice/.agent-hub/state";
    const tmpDir = "/private/tmp/bw-ro-pi";
    const agentDir = "/Users/alice/.pi/agent";
    const sessionsDir = "/Users/alice/.pi/agent/sessions";
    const authFile = "/Users/alice/.pi/agent/auth.json";
    const policy = buildReadonlyPolicy({ homeDir, stateDir, env: {} });
    const input = piReadonlySandboxInput({ homeDir, tmpDir, policy, env: {}, realpath: (p) => p });

    const macProfile = readonlySeatbeltProfile(input);
    expect(macProfile).toContain(`(allow file-write* (subpath "${tmpDir}"))`);
    expect(macProfile).toContain(`(allow file-write* (subpath "${sessionsDir}"))`);
    expect(macProfile).toContain(`(deny file-read* (subpath "${authFile}"))`);
    expect(macProfile).not.toContain(`(allow file-write* (subpath "${agentDir}"))`);

    const linuxArgs = readonlyBwrapArgs({ command: "/usr/local/bin/pi", args: [] }, input, {
      uid: 1000,
      exists: (p) => [tmpDir, sessionsDir, authFile].includes(p),
      realpath: (p) => p,
      isDirectory: (p) => p !== authFile,
    });
    const hasBind = (flag: string, target: string) =>
      linuxArgs.some((a, i) => a === flag && linuxArgs[i + 1] === target && linuxArgs[i + 2] === target);
    expect(hasBind("--bind", tmpDir)).toBe(true);
    expect(hasBind("--bind", sessionsDir)).toBe(true);
    expect(hasBind("--bind", agentDir)).toBe(false);
    expect(linuxArgs.some((a, i) => a === "--ro-bind" && linuxArgs[i + 1] === "/dev/null" && linuxArgs[i + 2] === authFile)).toBe(
      true,
    );
  });

  it("works when source agent dir is read-only (0500) without a sessions subdir yet, falling back sessions into tmpDir", async () => {
    if (process.platform === "win32") return;
    const root = makeTempRoot();
    const homeDir = join(root, "home");
    const stateDir = join(root, "state");
    const cwd = join(root, "repo");
    const tmpDir = join(root, "tmp");
    const sourceAgentDir = join(homeDir, ".pi", "agent");
    for (const d of [homeDir, stateDir, cwd, tmpDir, sourceAgentDir]) mkdirSync(d, { recursive: true });
    writeFileSync(join(sourceAgentDir, "auth.json"), JSON.stringify({ anthropic: { type: "api_key", key: "k" } }), {
      mode: 0o400,
    });
    chmodSync(sourceAgentDir, 0o500);
    try {
      let capturedSandbox: ReadonlySandboxInput | null = null;
      const prepared = await preparePiLaunch(
        makeRow(cwd),
        makeReadonlyFiles({ homeDir, stateDir, tmpDir, cwd }),
        false,
        {
          exePath: "/usr/local/bin/pi",
          homeDir,
          writeScopeSpawn: undefined,
          readonlySpawn: (base, input) => {
            capturedSandbox = input;
            return { ...base, osSandboxed: true };
          },
          log: undefined,
          sessionLabel: "test-ro-source",
        },
      );
      const stagedDir = prepared.childEnv.PI_CODING_AGENT_DIR!;
      expect(stagedDir.startsWith(`${tmpDir}/`)).toBe(true);
      expect(prepared.childEnv.PI_CODING_AGENT_SESSION_DIR).toBeUndefined();
      expect(existsSync(join(stagedDir, "sessions"))).toBe(false);
      expect(capturedSandbox!.writableDirs).not.toContain(sourceAgentDir);
      expect(capturedSandbox!.writableDirs).not.toContain(join(sourceAgentDir, "sessions"));
      mkdirSync(join(stagedDir, "auth.json.lock"));
      rmSync(join(stagedDir, "auth.json.lock"), { recursive: true });
    } finally {
      chmodSync(sourceAgentDir, 0o700);
    }
  });

  it("respects PI_CODING_AGENT_DIR inherited via process/driver env when files.env does not set it and denies its secrets", async () => {
    const root = makeTempRoot();
    const homeDir = join(root, "home");
    const stateDir = join(root, "state");
    const cwd = join(root, "repo");
    const tmpDir = join(root, "tmp");
    const hostAgentDir = join(root, "host-pi-agent");
    for (const d of [homeDir, stateDir, cwd, tmpDir, hostAgentDir]) mkdirSync(d, { recursive: true });
    const hostAuth = join(hostAgentDir, "auth.json");
    const hostModels = join(hostAgentDir, "models.json");
    writeFileSync(hostAuth, JSON.stringify({ magpie: { type: "api_key", key: "from-host-env" } }), {
      mode: 0o600,
    });

    const prev = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = hostAgentDir;
    try {
      let capturedSandbox: ReadonlySandboxInput | null = null;
      const prepared = await preparePiLaunch(
        makeRow(cwd),
        makeReadonlyFiles({ homeDir, stateDir, tmpDir, cwd, env: {} }),
        false,
        {
          exePath: "/usr/local/bin/pi",
          homeDir,
          writeScopeSpawn: undefined,
          readonlySpawn: (base, input) => {
            capturedSandbox = input;
            return { ...base, osSandboxed: true };
          },
          log: undefined,
          sessionLabel: "test-host-env",
        },
      );
      const stagedDir = prepared.childEnv.PI_CODING_AGENT_DIR!;
      expect(readFileSync(join(stagedDir, "auth.json"), "utf8")).toContain("from-host-env");
      expect(capturedSandbox!.secretPaths).toContain(hostAuth);
      expect(capturedSandbox!.secretPaths).toContain(hostModels);
      expect(capturedSandbox!.writableDirs).not.toContain(hostAgentDir);
    } finally {
      if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prev;
    }
  });

  it("denies custom PI_CODING_AGENT_DIR secrets and symlink targets from driver baseEnv and blocks settings->auth symlink", async () => {
    const root = makeTempRoot();
    const homeDir = join(root, "home");
    const stateDir = join(root, "state");
    const cwd = join(root, "repo");
    const tmpDir = join(root, "tmp");
    const driverAgentDir = join(root, "driver-pi-agent");
    const dotfilesDir = join(root, "dotfiles");
    for (const d of [homeDir, stateDir, cwd, tmpDir, driverAgentDir, dotfilesDir]) mkdirSync(d, { recursive: true });
    const realAuth = join(dotfilesDir, "driver-auth.json");
    writeFileSync(realAuth, JSON.stringify({ magpie: { type: "api_key", key: "from-driver-base-env" } }), {
      mode: 0o600,
    });
    symlinkSync(realAuth, join(driverAgentDir, "auth.json"));
    symlinkSync(join(driverAgentDir, "auth.json"), join(driverAgentDir, "settings.json"));

    let capturedSandbox: ReadonlySandboxInput | null = null;
    const prepared = await preparePiLaunch(
      makeRow(cwd),
      makeReadonlyFiles({ homeDir, stateDir, tmpDir, cwd, env: {} }),
      false,
      {
        exePath: "/usr/local/bin/pi",
        homeDir,
        baseEnv: { PI_CODING_AGENT_DIR: driverAgentDir },
        writeScopeSpawn: undefined,
        readonlySpawn: (base, input) => {
          capturedSandbox = input;
          return { ...base, osSandboxed: true };
        },
        log: undefined,
        sessionLabel: "test-driver-base-env",
      },
    );

    const stagedDir = prepared.childEnv.PI_CODING_AGENT_DIR!;
    expect(readFileSync(join(stagedDir, "auth.json"), "utf8")).toContain("from-driver-base-env");
    expect(existsSync(join(stagedDir, "settings.json"))).toBe(false);
    expect(capturedSandbox!.secretPaths).toContain(join(driverAgentDir, "auth.json"));
    expect(capturedSandbox!.secretPaths).toContain(realAuth);
    expect(capturedSandbox!.secretPaths).toContain(join(driverAgentDir, "models.json"));
  });

  it("skips cwd secret glob scan on macOS (relying on Seatbelt secretGlobs) while scanning on Linux and Windows", async () => {
    const root = makeTempRoot();
    const homeDir = join(root, "home");
    const dataDir = join(root, "data");
    const stateDir = join(dataDir, "state");
    const cwd = join(root, "repo");
    const tmpDir = join(root, "tmp");
    for (const d of [homeDir, stateDir, cwd, tmpDir]) mkdirSync(d, { recursive: true });
    const envFile = join(cwd, ".env");
    writeFileSync(envFile, "PI_TEST_SECRET=1");

    const platformDesc = Object.getOwnPropertyDescriptor(process, "platform")!;
    const runFor = async (os: NodeJS.Platform): Promise<ReadonlySandboxInput> => {
      Object.defineProperty(process, "platform", { ...platformDesc, value: os });
      try {
        let captured: ReadonlySandboxInput | null = null;
        await preparePiLaunch(
          makeRow(cwd),
          makeReadonlyFiles({ homeDir, stateDir, tmpDir, dataDir, cwd }),
          false,
          {
            exePath: "/usr/local/bin/pi",
            homeDir,
            writeScopeSpawn: undefined,
            readonlySpawn: (base, input) => {
              captured = input;
              return { ...base, osSandboxed: true };
            },
            log: undefined,
            sessionLabel: `test-scan-${os}`,
          },
        );
        return captured!;
      } finally {
        Object.defineProperty(process, "platform", platformDesc);
      }
    };

    const darwinInput = await runFor("darwin");
    expect(darwinInput.secretPaths).not.toContain(envFile);
    expect(darwinInput.secretGlobs).toContain("**/.env");

    const linuxInput = await runFor("linux");
    expect(linuxInput.secretPaths).toContain(envFile);
  });

  it("blocks staging symlinks and PI_CODING_AGENT_SESSION_DIR targeting policy.isolatedReadDir.root", () => {
    const root = makeTempRoot();
    const homeDir = join(root, "home");
    const stateDir = join(root, "state");
    const tmpDir = join(root, "tmp");
    const isoRoot = join(root, "bw-scmem-owner");
    const siblingSnapshot = join(isoRoot, "a".repeat(32));
    const sourceAgentDir = join(homeDir, ".pi", "agent");
    for (const d of [homeDir, stateDir, tmpDir, siblingSnapshot, sourceAgentDir]) mkdirSync(d, { recursive: true });
    writeFileSync(join(siblingSnapshot, "MEMORY.md"), "OTHER_PM_SECRET");
    symlinkSync(join(siblingSnapshot, "MEMORY.md"), join(sourceAgentDir, "settings.json"));

    const policy = buildReadonlyPolicy({
      homeDir,
      stateDir,
      isolatedReadDir: { root: isoRoot },
    });
    const env = { PI_CODING_AGENT_SESSION_DIR: join(isoRoot, "sessions") };
    const staged = preparePiReadonlyAgentDir({ homeDir, tmpDir, policy, env });
    expect(existsSync(join(staged.agentDir, "settings.json"))).toBe(false);
    expect(staged.sessionsDir).toBe(join(staged.agentDir, "sessions"));

    const sandbox = piReadonlySandboxInput({
      homeDir,
      tmpDir,
      policy,
      env,
      sessionsDir: join(isoRoot, "sessions"),
    });
    expect(sandbox.writableDirs).not.toContain(join(isoRoot, "sessions"));

    // Hardlinked files (nlink > 1) are also rejected so state/ files cannot be copied out via hardlinks.
    const stateSecret = join(stateDir, "ui-token");
    writeFileSync(stateSecret, "PI_HARDLINK_SECRET");
    linkSync(stateSecret, join(sourceAgentDir, "keybindings.json"));
    const stagedHardlink = preparePiReadonlyAgentDir({ homeDir, tmpDir, policy });
    expect(existsSync(join(stagedHardlink.agentDir, "keybindings.json"))).toBe(false);
  });
});
