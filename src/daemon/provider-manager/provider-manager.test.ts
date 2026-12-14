import { createServer, type Server } from "node:http";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AGENT_VENDORS,
  API_PATHS,
  PEER_CLIENT_SCOPE_HEADER,
  PROVIDER_JOB_LOG_MAX_BYTES,
  PROVIDER_JOB_LOG_MAX_LINES,
  uiCookieName,
  vendorSpec,
  type AgentVendor,
  type ProvidersStatusResponse,
} from "../../shared/index.ts";
import { resolveHubPaths } from "../../shared/paths.ts";
import { VENDOR_DAEMONS } from "../../vendors/daemon-registry.ts";
import type { AuthFlowHooks } from "../../vendors/daemon-types.ts";
import {
  forwardValidatedLoopbackCallback,
  parseLoopbackCallbackContract,
  validateLoopbackCallbackUrl,
} from "../../vendors/_common/setup/loopback-callback.ts";
import { patchAgySettingsModelProvider } from "../../vendors/agy/setup.ts";
import { createDeepSeekCatalogSource, hasDeepSeekLocalCredentials } from "../../vendors/deepseek/catalog.ts";
import {
  DEEPSEEK_PINNED_NPM_SPEC,
  parseDeepSeekCredentialsYaml,
  resolveDeepSeekCredentialsPath,
} from "../../vendors/deepseek/setup.ts";
import { readPiAuthMap, resolvePiAuthJsonPath } from "../../vendors/pi/setup.ts";
import { createModelCatalogs } from "../driver/model-catalog.ts";
import { isAlive } from "../driver/process.ts";
import { approveNode, loginNode, startTestRelay } from "../mesh/test-helpers.ts";
import { startTestDevice } from "../peers/test-helpers.ts";
import * as win32Platform from "../platform/win32/process-tree.ts";
import { openTestDb } from "../store/test-helpers.ts";
import { writeExecutableNodeScript } from "../../../test/fake-cli-shim.ts";
import { buildWritePidFileSnippet, waitForPidFile } from "../../../test/pid-file.ts";
import { FakeLedger } from "../ui-server/fake-ledger.ts";
import { createUiServer } from "../ui-server/server.ts";
import { createBrowserSessions } from "../ui-server/sessions.ts";
import { testLogin } from "../ui-server/test-login.ts";
import { createVendorCatalogSources } from "../vendors/index.ts";
import {
  assertSafeHttpsScriptUrl,
  BoundedJobLogBuffer,
  buildWindowsPowerShellArgs,
  createManagedProviderSecrets,
  createProviderManager,
  createVendorRuntimeResolver,
  redactProviderLog,
  resolveNpmCliJsPath,
} from "./index.ts";

function makeTempDir(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

function isolatedVendorPaths(home: string, ...allowed: AgentVendor[]): NodeJS.ProcessEnv {
  return Object.fromEntries(AGENT_VENDORS.filter((vendor) => !allowed.includes(vendor))
    .map((vendor) => [vendorSpec(vendor).cli.envVar, join(home, "missing", vendor)]));
}

function writeExecutable(filePath: string, body: string): string {
  mkdirSync(join(filePath, ".."), { recursive: true });
  writeFileSync(filePath, body, { mode: 0o755 });
  chmodSync(filePath, 0o755);
  return filePath;
}

async function waitForCondition(check: () => boolean | Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Condition did not settle within ${timeoutMs}ms`);
}

describe("provider-manager：6 家白名单安装与更新配方、PowerShell 安全参数与 npm-cli 定位", () => {
  it("核对 6 家厂商在 darwin / linux / win32 三平台的白名单安装与更新配方", () => {
    expect(VENDOR_DAEMONS.claude.setup!.installRecipe("darwin")).toEqual({
      kind: "posix_script",
      scriptUrl: "https://claude.ai/install.sh",
      shell: "bash",
    });
    expect(VENDOR_DAEMONS.claude.setup!.installRecipe("win32")).toEqual({
      kind: "powershell_script",
      scriptUrl: "https://claude.ai/install.ps1",
    });
    const claudeUpdate = VENDOR_DAEMONS.claude.setup!.updateRecipe("darwin");
    expect(claudeUpdate.kind).toBe("cli_subcommand");
    if (claudeUpdate.kind === "cli_subcommand") {
      expect(claudeUpdate.canUse?.("/Users/u/.local/bin/claude", "darwin")).toBe(true);
      expect(claudeUpdate.canUse?.("/opt/homebrew/bin/claude", "darwin")).toBe(false);
    }

    expect(VENDOR_DAEMONS.agy.setup!.installRecipe("linux")).toEqual({
      kind: "posix_script",
      scriptUrl: "https://antigravity.google/cli/install.sh",
      shell: "bash",
    });
    expect(VENDOR_DAEMONS.agy.setup!.installRecipe("win32")).toEqual({
      kind: "powershell_script",
      scriptUrl: "https://antigravity.google/cli/install.ps1",
    });

    expect(VENDOR_DAEMONS.codex.setup!.installRecipe("darwin")).toEqual({
      kind: "posix_script",
      scriptUrl: "https://chatgpt.com/codex/install.sh",
      shell: "sh",
      env: { CODEX_NON_INTERACTIVE: "1" },
    });
    expect(VENDOR_DAEMONS.codex.setup!.installRecipe("win32")).toEqual({
      kind: "npm",
      packageSpec: "@openai/codex",
    });

    const piWin = VENDOR_DAEMONS.pi.setup!.installRecipe("win32");
    expect(piWin).toEqual({
      kind: "powershell_script",
      scriptUrl: "https://pi.dev/install.ps1",
      fallback: {
        kind: "npm",
        packageSpec: "@earendil-works/pi-coding-agent",
        extraArgs: ["--ignore-scripts"],
      },
    });

    expect(VENDOR_DAEMONS.deepseek.setup!.installRecipe("darwin")).toEqual({
      kind: "npm",
      packageSpec: DEEPSEEK_PINNED_NPM_SPEC,
    });
    expect(VENDOR_DAEMONS.deepseek.setup!.installRecipe("win32")).toEqual({
      kind: "npm",
      packageSpec: DEEPSEEK_PINNED_NPM_SPEC,
    });

    expect(VENDOR_DAEMONS.cursor.setup!.installRecipe("win32")).toEqual({
      kind: "powershell_script",
      scriptUrl: "https://cursor.com/install?win32=true",
    });
  });

  it("拒绝非 HTTPS 或含引号注入字符的脚本 URL，且能定位宿主 Node 24 的 npm-cli.js", () => {
    expect(() => assertSafeHttpsScriptUrl("http://claude.ai/install.sh")).toThrow();
    expect(() => assertSafeHttpsScriptUrl("https://evil.example/install.ps1';calc.exe;'")).toThrow();
    expect(() => assertSafeHttpsScriptUrl("https://user:pass@claude.ai/install.sh")).toThrow();

    const psArgs = buildWindowsPowerShellArgs("https://cursor.com/install?win32=true");
    expect(psArgs.slice(0, 5)).toEqual([
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-Command",
    ]);
    expect(psArgs[5]).toContain("Invoke-RestMethod -UseBasicParsing -Uri 'https://cursor.com/install?win32=true'");

    const npmCli = resolveNpmCliJsPath();
    expect(npmCli).not.toBeNull();
    expect(existsSync(npmCli!)).toBe(true);
  });
});

describe("provider-manager：脱敏与有界环形日志缓冲（16 KiB / 80 行 / \\r 进度条）", () => {
  it("彻底擦除 API Key、Bearer Token、OAuth code / state / access_token 与环境变量键值", () => {
    const raw = [
      "\x1b[32mAuth callback: http://127.0.0.1:54321/callback?code=sec_code_999&state=st_abc123&access_token=tok_xyz\x1b[0m",
      "Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",
      "Using key sk-proj-AbCdEfGhIjKlMnOp123456 and AIzaSyD-1234567890abcdefGHIJKLMN and key_live_9876543210",
      "ANTHROPIC_API_KEY=sk-ant-api03-secretvalue",
    ].join("\n");

    const clean = redactProviderLog(raw);
    expect(clean).not.toContain("sec_code_999");
    expect(clean).not.toContain("st_abc123");
    expect(clean).not.toContain("tok_xyz");
    expect(clean).not.toContain("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9");
    expect(clean).not.toContain("sk-proj-AbCdEfGhIjKlMnOp123456");
    expect(clean).not.toContain("AIzaSyD-1234567890abcdefGHIJKLMN");
    expect(clean).not.toContain("key_live_9876543210");
    expect(clean).not.toContain("sk-ant-api03-secretvalue");
    expect(clean).toContain("code=[REDACTED]");
    expect(clean).toContain("state=[REDACTED]");
    expect(clean).toContain("Bearer [REDACTED]");
  });

  it("BoundedJobLogBuffer 处理 \\r 进度条刷新，严格限制 <= 80 行且 <= 16 KiB", () => {
    const buf = new BoundedJobLogBuffer({ initialProgress: "Starting…" });
    for (let pct = 1; pct <= 100; pct += 10) {
      buf.append(`Downloading archive (${pct}%)...\r`);
    }
    expect(buf.progressLine).toBe("Downloading archive (91%)...");
    expect(buf.toString()).toBe("");

    for (let i = 0; i < 200; i += 1) {
      buf.append(`Step ${i}: installing module with secret sk-testSecretKeyValue1234567890 ${"x".repeat(160)}\n`);
    }
    const tail = buf.toString();
    const lines = tail.split("\n");
    expect(lines.length).toBeLessThanOrEqual(PROVIDER_JOB_LOG_MAX_LINES);
    expect(Buffer.byteLength(tail, "utf8")).toBeLessThanOrEqual(PROVIDER_JOB_LOG_MAX_BYTES);
    expect(tail).not.toContain("sk-testSecretKeyValue1234567890");
    expect(tail).toContain("Step 199:");
  });
});

describe("provider-manager：受管密钥库、各家凭据落盘与回环回调 6 重防 SSRF 校验", () => {
  const tempDirs: string[] = [];
  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("provider-secrets.json 强制 0600 原子写入、无明文指纹，并感知外部变更与 64 KiB 体积守卫", () => {
    const dir = makeTempDir("fusa-secrets-test-");
    tempDirs.push(dir);
    const secretsFile = join(dir, "state", "provider-secrets.json");
    const store = createManagedProviderSecrets(secretsFile);

    expect(store.fingerprint("claude")).toBe("0");
    store.set("claude", { ANTHROPIC_API_KEY: "sk-ant-real-secret-key" });
    expect(store.has("claude", "ANTHROPIC_API_KEY")).toBe(true);
    expect(store.getEnv("claude")).toEqual({ ANTHROPIC_API_KEY: "sk-ant-real-secret-key" });

    if (process.platform !== "win32") {
      const mode = statSync(secretsFile).mode & 0o777;
      expect(mode).toBe(0o600);
    }
    const fp1 = store.fingerprint("claude");
    expect(fp1).not.toBe("0");
    expect(fp1).not.toContain("sk-ant");

    // 外部文件被删除时立即感知失效
    rmSync(secretsFile);
    expect(store.has("claude", "ANTHROPIC_API_KEY")).toBe(false);
    expect(store.fingerprint("claude")).toBe("0");

    // 超出 64 KiB 上限时安全拒绝读取，不崩
    writeFileSync(secretsFile, "x".repeat(70 * 1024), { mode: 0o600 });
    expect(store.keys("claude")).toEqual([]);
  });

  it("Antigravity settings.json 双开关联动、DeepSeek .credentials.yaml 0600+v1+PKCE、Pi 多子模型商合并", async () => {
    const home = makeTempDir("fusa-vendor-creds-");
    tempDirs.push(home);
    const secrets = createManagedProviderSecrets(join(home, ".agent-hub", "state", "provider-secrets.json"));

    const makeCtx = (vendor: (typeof AGENT_VENDORS)[number]) => ({
      platform: process.platform,
      userHome: home,
      availability: "signed_out" as const,
      executablePath: () => `/nonexistent/${vendor}`,
      installed: () => false,
      env: () => ({ HOME: home }),
      secrets,
    });

    // 1. Antigravity: 保留已有 JSONC 注释与无关字段，联动增删 modelProvider: "gemini"
    const agySettingsDir = join(home, ".gemini", "antigravity-cli");
    mkdirSync(agySettingsDir, { recursive: true });
    const agySettingsFile = join(agySettingsDir, "settings.json");
    writeFileSync(agySettingsFile, '// user comment\n{\n  "theme": "light"\n}\n', { mode: 0o600 });

    await VENDOR_DAEMONS.agy.setup!.saveApiKey!(makeCtx("agy"), { apiKey: "AIzaSyTestKey1234567890" });
    const patchedAgy = readFileSync(agySettingsFile, "utf8");
    expect(patchedAgy).toContain("// user comment");
    expect(patchedAgy).toContain('"theme": "light"');
    expect(patchedAgy).toContain('"modelProvider": "gemini"');
    expect(secrets.getEnv("agy")).toEqual({ GEMINI_API_KEY: "AIzaSyTestKey1234567890" });

    await VENDOR_DAEMONS.agy.setup!.signOut(makeCtx("agy"));
    const clearedAgy = readFileSync(agySettingsFile, "utf8");
    expect(clearedAgy).toContain('"theme": "light"');
    expect(clearedAgy).not.toContain('"modelProvider"');
    expect(secrets.keys("agy")).toEqual([]);
    patchAgySettingsModelProvider(home, "clear");

    // 2. DeepSeek: .credentials.yaml 必须为 0600 + version: 1 + refs.DEEPSEEK_API_KEY，且被零子进程 catalog 立即识别
    await VENDOR_DAEMONS.deepseek.setup!.saveApiKey!(makeCtx("deepseek"), { apiKey: "sk-ds-key-123456789" });
    const dshCredFile = resolveDeepSeekCredentialsPath(makeCtx("deepseek"));
    if (process.platform !== "win32") {
      expect(statSync(dshCredFile).mode & 0o077).toBe(0);
    }
    const rawYaml = readFileSync(dshCredFile, "utf8");
    expect(rawYaml.startsWith("version: 1\n")).toBe(true);
    const parsedYaml = parseDeepSeekCredentialsYaml(rawYaml);
    expect(parsedYaml.refs.DEEPSEEK_API_KEY).toBe("sk-ds-key-123456789");
    expect(hasDeepSeekLocalCredentials({ HOME: home })).toBe(true);

    // DeepSeek 原厂 PKCE OAuth 流 + 远端粘贴回环 URL 转发换票
    let fakePlatformServer: Server | null = null;
    try {
      let fakeOrigin = "";
      fakePlatformServer = createServer((req, res) => {
        let body = "";
        req.on("data", (c) => (body += c));
        req.on("end", () => {
          res.setHeader("content-type", "application/json");
          if (req.url === "/auth-api/v0/dsh/auth_init") {
            const parsed = JSON.parse(body) as { redirect_uri: string; state: string };
            const authUrl = `${fakeOrigin}/dsh/authorize?redirect_uri=${encodeURIComponent(parsed.redirect_uri)}&state=${encodeURIComponent(parsed.state)}`;
            res.end(
              JSON.stringify({
                code: 0,
                data: {
                  biz_code: 0,
                  biz_data: { authorize_url: authUrl, authorize_id: "aid-1", expires_in: 300 },
                },
              }),
            );
            return;
          }
          if (req.url === "/auth-api/v0/dsh/auth_exchange") {
            res.end(
              JSON.stringify({
                code: 0,
                data: {
                  biz_code: 0,
                  biz_data: { token: "dsh_live_grant_token_abc", authorized_url: `${fakeOrigin}/dsh/authorized` },
                },
              }),
            );
            return;
          }
          res.statusCode = 404;
          res.end("{}");
        });
      });
      const platformPort = await new Promise<number>((resolve) => {
        fakePlatformServer!.listen(0, "127.0.0.1", () => {
          resolve((fakePlatformServer!.address() as { port: number }).port);
        });
      });
      fakeOrigin = `http://127.0.0.1:${platformPort}`;

      let capturedAuthorizeUrl: string | null = null;
      const dshFlowPromise = VENDOR_DAEMONS.deepseek.setup!.startAuthFlow!(
        {
          ...makeCtx("deepseek"),
          env: () => ({ HOME: home, DSH_PLATFORM_ORIGIN: fakeOrigin }),
        },
        { methodId: "browser" },
        {
          onAuthorizeUrl: (u) => {
            capturedAuthorizeUrl = u;
          },
          onDeviceCode: () => {},
          onUserInput: () => {},
        },
        AbortSignal.timeout(5_000),
      );
      await waitForCondition(() => capturedAuthorizeUrl !== null);
      const contract = parseLoopbackCallbackContract(capturedAuthorizeUrl!);
      expect(contract).not.toBeNull();
      const pastedUrl = `http://127.0.0.1:${contract!.port}${contract!.pathname}?code=pkce_code_777&state=${encodeURIComponent(contract!.expectedState!)}`;
      const validated = validateLoopbackCallbackUrl(pastedUrl, contract);
      expect(validated.ok).toBe(true);
      if (validated.ok) {
        await forwardValidatedLoopbackCallback(validated.url);
      }
      await dshFlowPromise;

      const afterGrant = parseDeepSeekCredentialsYaml(readFileSync(dshCredFile, "utf8"));
      expect(afterGrant.refs.DEEPSEEK_API_KEY).toBe("sk-ds-key-123456789");
      expect(afterGrant.records["deepseek-account-platform/default"]).toMatchObject({
        kind: "grant",
        payload: { version: 1, token: "dsh_live_grant_token_abc", issuer: fakeOrigin },
      });
    } finally {
      fakePlatformServer?.close();
    }

    await VENDOR_DAEMONS.deepseek.setup!.signOut(makeCtx("deepseek"));
    expect(hasDeepSeekLocalCredentials({ HOME: home })).toBe(false);

    // 3. Pi: 多子模型商合并写入 auth.json（0600），单个登出不影响另一家
    await VENDOR_DAEMONS.pi.setup!.saveApiKey!(makeCtx("pi"), { targetId: "deepseek", apiKey: "sk-pi-ds-1" });
    await VENDOR_DAEMONS.pi.setup!.saveApiKey!(makeCtx("pi"), { targetId: "openai", apiKey: "sk-pi-oa-2" });
    const piAuthFile = resolvePiAuthJsonPath(makeCtx("pi"));
    if (process.platform !== "win32") {
      expect(statSync(piAuthFile).mode & 0o777).toBe(0o600);
    }
    expect(Object.keys(readPiAuthMap(piAuthFile)).sort()).toEqual(["deepseek", "openai"]);

    const piInspected2 = await VENDOR_DAEMONS.pi.setup!.inspectAuth(makeCtx("pi"));
    expect(piInspected2.accountSummary).toBe("2 configured");
    expect(piInspected2.canSignOut).toBe(true);

    await VENDOR_DAEMONS.pi.setup!.signOut(makeCtx("pi"), { targetId: "deepseek" });
    expect(Object.keys(readPiAuthMap(piAuthFile))).toEqual(["openai"]);
    const piInspected1 = await VENDOR_DAEMONS.pi.setup!.inspectAuth(makeCtx("pi"));
    expect(piInspected1.accountSummary).toBe("1 configured");

    await VENDOR_DAEMONS.pi.setup!.signOut(makeCtx("pi"));
    expect(Object.keys(readPiAuthMap(piAuthFile))).toEqual([]);
  });

  it("回环回调 6 重防 SSRF 硬校验：逐一拦截无契约、账密/锚点、非回环主机、错端口、错路径、错 state，且零重定向跟随、丢弃响应体", async () => {
    const authUrl =
      "https://auth.openai.com/authorize?client_id=abc&redirect_uri=" +
      encodeURIComponent("http://127.0.0.1:41234/auth/callback") +
      "&state=expected_state_token_999";
    const contract = parseLoopbackCallbackContract(authUrl);
    expect(contract).toEqual({
      port: 41234,
      pathname: "/auth/callback",
      expectedState: "expected_state_token_999",
    });

    // ① 无契约
    expect(validateLoopbackCallbackUrl("http://127.0.0.1:41234/auth/callback?code=1&state=expected_state_token_999", null).ok).toBe(false);
    // ② 含账密或 fragment
    expect(validateLoopbackCallbackUrl("http://user:pw@127.0.0.1:41234/auth/callback?code=1&state=expected_state_token_999", contract).ok).toBe(false);
    expect(validateLoopbackCallbackUrl("http://127.0.0.1:41234/auth/callback?code=1&state=expected_state_token_999#frag", contract).ok).toBe(false);
    // ③ 非 http 或非回环主机（防外网与内网 SSRF）
    expect(validateLoopbackCallbackUrl("https://127.0.0.1:41234/auth/callback?code=1&state=expected_state_token_999", contract).ok).toBe(false);
    expect(validateLoopbackCallbackUrl("http://169.254.169.254:41234/auth/callback?code=1&state=expected_state_token_999", contract).ok).toBe(false);
    expect(validateLoopbackCallbackUrl("http://192.168.1.10:41234/auth/callback?code=1&state=expected_state_token_999", contract).ok).toBe(false);
    // ④ 篡改端口（试图扫本机别的端口）
    expect(validateLoopbackCallbackUrl("http://127.0.0.1:4317/auth/callback?code=1&state=expected_state_token_999", contract).ok).toBe(false);
    // ⑤ 篡改路径或缺失 code
    expect(validateLoopbackCallbackUrl("http://127.0.0.1:41234/admin/shutdown?code=1&state=expected_state_token_999", contract).ok).toBe(false);
    expect(validateLoopbackCallbackUrl("http://127.0.0.1:41234/auth/callback?state=expected_state_token_999", contract).ok).toBe(false);
    // ⑥ 篡改或缺失 state
    expect(validateLoopbackCallbackUrl("http://127.0.0.1:41234/auth/callback?code=1&state=wrong_state", contract).ok).toBe(false);
    expect(validateLoopbackCallbackUrl("http://127.0.0.1:41234/auth/callback?code=1", contract).ok).toBe(false);

    // 真实回环监听验证：返回 302 指向不可达外网时绝不跟随重定向，且正常视为送达成功
    let hitCount = 0;
    const srv = createServer((_req, res) => {
      hitCount += 1;
      res.writeHead(302, { location: "http://192.0.2.1:9999/never-follow" });
      res.end("SENSITIVE_LOCAL_BODY_NEVER_RETURNED");
    });
    const realPort = await new Promise<number>((resolve) => {
      srv.listen(0, "127.0.0.1", () => resolve((srv.address() as { port: number }).port));
    });
    try {
      const liveContract = { port: realPort, pathname: "/auth/callback", expectedState: "s123" };
      const okRes = validateLoopbackCallbackUrl(
        `http://localhost:${realPort}/auth/callback?code=ok_code&state=s123`,
        liveContract,
      );
      expect(okRes.ok).toBe(true);
      if (okRes.ok) {
        const ret = await forwardValidatedLoopbackCallback(okRes.url);
        expect(ret).toBeUndefined();
      }
      expect(hitCount).toBe(1);
    } finally {
      srv.close();
    }
  });
});

describe("provider-manager and ui-server: install, sign-in, cancellation, and client isolation", () => {
  const tempDirs: string[] = [];
  afterEach(() => {
    vi.restoreAllMocks();
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("waits for a hanging version CLI to exit before close returns", async () => {
    const home = makeTempDir("bellwood-provider-close-");
    tempDirs.push(home);
    const pidFile = join(home, "version.pid");
    const binary = writeExecutableNodeScript(join(home, "cursor"), [
      'if (process.argv[2] !== "--version") process.exit(1);',
      buildWritePidFileSnippet(pidFile),
      "setInterval(() => {}, 1000);",
    ].join("\n"), { cjs: true });
    const baseEnv = { ...isolatedVendorPaths(home), [vendorSpec("cursor").cli.envVar]: binary, HOME: home, USERPROFILE: home };
    const paths = resolveHubPaths(baseEnv, home);
    const secrets = createManagedProviderSecrets(paths.providerSecretsFile);
    const runtime = createVendorRuntimeResolver({ paths, userHome: home, baseEnv, secrets });
    const models = createModelCatalogs({ sources: {} });
    const manager = createProviderManager({ runtime, models });
    const status = manager.getStatus({ ownerKey: "session:1" });

    try {
      const pid = await waitForPidFile(pidFile, { timeout: 4_000 });
      expect(isAlive(pid)).toBe(true);
      await manager.close();
      expect(isAlive(pid)).toBe(false);
    } finally {
      await manager.close();
      await Promise.allSettled([status, models.close()]);
    }
  });

  it("skips probes for missing CLIs and refreshes versions and catalogs after install and sign-in", async () => {
    const root = makeTempDir("fusa-providers-e2e-");
    tempDirs.push(root);
    const userHome = join(root, "home");
    const hubHome = join(userHome, ".agent-hub");
    mkdirSync(userHome, { recursive: true });

    const baseEnv: Record<string, string | undefined> = {
      ...isolatedVendorPaths(userHome, "claude"),
      HOME: userHome,
      PATH: "/usr/bin:/bin",
    };
    const paths = resolveHubPaths(baseEnv, userHome);
    const secrets = createManagedProviderSecrets(paths.providerSecretsFile);
    const runtime = createVendorRuntimeResolver({
      paths,
      userHome,
      baseEnv,
      platform: "darwin",
      execPath: "",
      secrets,
    });

    const models = createModelCatalogs({
      sources: createVendorCatalogSources(
        Object.fromEntries(
          AGENT_VENDORS.map((vendor) => [
            vendor,
            {
              path: () => runtime.resolveExecutablePath(vendor),
              cwd: userHome,
              env: () => runtime.resolveVendorEnv(vendor),
              installed: () => runtime.installed(vendor),
              fingerprint: () => runtime.catalogFingerprint(vendor),
            },
          ]),
        ) as Parameters<typeof createVendorCatalogSources>[0],
      ),
    });

    let allowInstallFinish!: () => void;
    const installGate = new Promise<void>((resolve) => {
      allowInstallFinish = resolve;
    });

    const manager = createProviderManager({
      runtime,
      models,
      recipeRunner: {
        async install(_recipe, ctx) {
          ctx.logBuffer.append("Downloading package archive...\n");
          await Promise.race([
            installGate,
            new Promise<void>((_res, rej) => {
              ctx.signal.addEventListener("abort", () => rej(new Error("cancelled")), { once: true });
            }),
          ]);
          if (ctx.signal.aborted) throw new Error("cancelled");
          // 将真实可执行的假 claude 安装到 ~/.local/bin/claude（注意 baseEnv.PATH 只有 /usr/bin:/bin，专门验证 GUI 免重启兜底发现！）
          const binPath = join(userHome, ".local", "bin", "claude");
          const jsPath = join(userHome, ".local", "bin", "fake-claude.cjs");
          const authMarker = join(userHome, ".claude", ".credentials.json");
          const claudeJson = join(userHome, ".claude.json");
          const fakeClaudeJs = [
            'const { spawnSync } = require("node:child_process");',
            'const { existsSync, mkdirSync, writeFileSync } = require("node:fs");',
            'const { createInterface } = require("node:readline");',
            `const authMarker = ${JSON.stringify(authMarker)};`,
            `const claudeJson = ${JSON.stringify(claudeJson)};`,
            `const claudeDir = ${JSON.stringify(join(userHome, ".claude"))};`,
            "const args = process.argv.slice(2);",
            'if (args[0] === "auth" && args[1] === "status") {',
            "  console.log(JSON.stringify({ loggedIn: existsSync(authMarker) }));",
            "  process.exit(0);",
            "}",
            'if (args[0] === "auth" && args[1] === "login") {',
            '  const url = "https://claude.ai/oauth/authorize?redirect_uri=http%3A%2F%2F127.0.0.1%3A55667%2Fcallback&state=st_claude_1";',
            "  if (process.env.BROWSER) spawnSync(process.env.BROWSER, [url], { stdio: 'ignore' });",
            "  const rl = createInterface({ input: process.stdin });",
            '  rl.once("line", (line) => {',
            '    if (line.trim() === "valid-auth-code-42") {',
            "      mkdirSync(claudeDir, { recursive: true });",
            '      writeFileSync(authMarker, "{\\"ok\\":true}", { mode: 0o600 });',
            '      writeFileSync(claudeJson, JSON.stringify({ oauthAccount: { emailAddress: "dev@fusa.app" } }), { mode: 0o600 });',
            "      process.exit(0);",
            "    }",
            '    console.error("Invalid code"); process.exit(1);',
            "  });",
            "} else {",
            "  const rl = createInterface({ input: process.stdin });",
            '  rl.once("line", (line) => {',
            "    const req = JSON.parse(line);",
            '    const account = existsSync(authMarker) ? { email: "dev@fusa.app" } : {};',
            "    console.log(JSON.stringify({",
            '      type: "control_response",',
            "      response: {",
            '        subtype: "success",',
            "        request_id: req.request_id,",
            '        response: { models: [{ value: "claude-sonnet-5-5", displayName: "Claude Sonnet 5.5" }], account },',
            "      },",
            "    }));",
            "    process.exit(0);",
            "  });",
            "}",
          ].join("\n");
          mkdirSync(join(userHome, ".local", "bin"), { recursive: true });
          writeFileSync(jsPath, fakeClaudeJs, { mode: 0o600 });
          writeExecutable(binPath, `#!/bin/sh
if [ "$1" = "--version" ]; then
  printf '%s\\n' '2.1.323 (Claude Code)'
  exit 0
fi
exec "${process.execPath}" "${jsPath}" "$@"
`);
        },
        async update() {},
        async installGit() {},
      },
    });

    const db = openTestDb();
    const port = 4391;
    const host = `127.0.0.1:${port}`;
    const app = createUiServer({
      ledger: new FakeLedger().asLedger(),
      token: "secret-ui-token-0123456789abcdef",
      db,
      port,
      uploadsDir: paths.uploadsDir,
      sentFilesDir: paths.sentFilesDir,
      staticDir: join(hubHome, "no-static"),
      models,
      providers: manager,
    });

    try {
      const clientA = testLogin(db, port);
      const clientB = testLogin(db, port);
      const spawnSpy = vi.spyOn(win32Platform, "spawnOwnedProcess");
      const initialRes = await app.inject({
        method: "GET",
        url: API_PATHS.providers,
        headers: { host, cookie: clientA.cookie() },
      });
      expect(initialRes.statusCode).toBe(200);
      expect(spawnSpy).not.toHaveBeenCalled();
      expect(Buffer.byteLength(initialRes.body, "utf8")).toBeLessThan(8 * 1024);
      spawnSpy.mockRestore();

      const initialBody = initialRes.json() as ProvidersStatusResponse;
      expect(initialBody.providers.map((p) => p.vendor)).toEqual([...AGENT_VENDORS]);
      const claudeBefore = initialBody.providers.find((p) => p.vendor === "claude")!;
      expect(claudeBefore.installed).toBe(false);
      expect(claudeBefore.availability).toBe("not_installed");
      expect(claudeBefore.canInstall).toBe(true);

      // 3. 发起一键安装：异步秒回 running，重复点击幂等返回同一 jobId，安装期间禁止发起登录（409）
      const startInstallRes = await app.inject({
        method: "POST",
        url: API_PATHS.providerInstall("claude"),
        headers: { host, origin: `http://${host}`, cookie: clientA.cookie() },
        payload: {},
      });
      expect(startInstallRes.statusCode).toBe(200);
      const installingItem = startInstallRes.json();
      expect(installingItem.job.phase).toBe("running");

      const dupInstallRes = await app.inject({
        method: "POST",
        url: API_PATHS.providerInstall("claude"),
        headers: { host, origin: `http://${host}`, cookie: clientA.cookie() },
        payload: {},
      });
      expect(dupInstallRes.json().job.jobId).toBe(installingItem.job.jobId);

      const conflictAuthRes = await app.inject({
        method: "POST",
        url: API_PATHS.providerAuthStart("claude"),
        headers: { host, origin: `http://${host}`, cookie: clientA.cookie() },
        payload: { methodId: "browser" },
      });
      expect(conflictAuthRes.statusCode).toBe(409);

      // 放行安装完成：无需重启守护进程，~/.local/bin/claude 自动被发现、版本号与 ModelCatalog 自动刷新为 signed_out
      allowInstallFinish();
      await waitForCondition(async () => {
        const r = await app.inject({
          method: "GET",
          url: API_PATHS.providers,
          headers: { host, cookie: clientA.cookie() },
        });
        const item = (r.json() as ProvidersStatusResponse).providers.find((p) => p.vendor === "claude")!;
        return item.job?.phase === "succeeded";
      });

      const afterInstallRes = await app.inject({
        method: "GET",
        url: API_PATHS.providers,
        headers: { host, cookie: clientA.cookie() },
      });
      const claudeInstalled = (afterInstallRes.json() as ProvidersStatusResponse).providers.find(
        (p) => p.vendor === "claude",
      )!;
      expect(claudeInstalled.installed).toBe(true);
      expect(claudeInstalled.version).toBe("2.1.323");
      expect(claudeInstalled.availability).toBe("signed_out");
      expect(runtime.resolveExecutablePath("claude")).toBe(join(userHome, ".local", "bin", "claude"));

      // 4. 客户端 A 发起 Browser OAuth 登录：BROWSER 拦截器秒捕 URL，客户端 B 被严格隔离脱敏
      const authStartRes = await app.inject({
        method: "POST",
        url: API_PATHS.providerAuthStart("claude"),
        headers: { host, origin: `http://${host}`, cookie: clientA.cookie() },
        payload: { methodId: "browser", variantId: "claudeai" },
      });
      expect(authStartRes.statusCode).toBe(200);
      let authStartedA = authStartRes.json();
      expect(["starting", "waiting_browser"]).toContain(authStartedA.authFlow.phase);
      if (authStartedA.authFlow.phase === "starting") {
        await waitForCondition(async () => {
          const r = await app.inject({
            method: "GET",
            url: API_PATHS.providers,
            headers: { host, cookie: clientA.cookie() },
          });
          authStartedA = (r.json() as ProvidersStatusResponse).providers.find((p) => p.vendor === "claude")!;
          return authStartedA.authFlow?.phase === "waiting_browser";
        });
      }
      expect(authStartedA.authFlow.phase).toBe("waiting_browser");
      expect(authStartedA.authFlow.authorizeUrl).toContain("https://claude.ai/oauth/authorize");
      expect(authStartedA.authFlow.ownedByOtherClient).toBe(false);

      const viewFromB = await app.inject({
        method: "GET",
        url: API_PATHS.providers,
        headers: { host, cookie: clientB.cookie() },
      });
      const claudeForB = (viewFromB.json() as ProvidersStatusResponse).providers.find(
        (p) => p.vendor === "claude",
      )!;
      expect(claudeForB.authFlow?.ownedByOtherClient).toBe(true);
      expect(claudeForB.authFlow?.authorizeUrl).toBeNull();

      // 客户端 B 试图提交授权码或取消均被 403 拦截
      const hijackRes = await app.inject({
        method: "POST",
        url: API_PATHS.providerAuthSubmit("claude"),
        headers: { host, origin: `http://${host}`, cookie: clientB.cookie() },
        payload: { flowId: authStartedA.authFlow.flowId, input: "valid-auth-code-42" },
      });
      expect(hijackRes.statusCode).toBe(403);

      // 客户端 A 提交正确授权码：子进程落盘退出，ModelCatalogs 免重启当场变为 available，显示账号邮箱
      const submitRes = await app.inject({
        method: "POST",
        url: API_PATHS.providerAuthSubmit("claude"),
        headers: { host, origin: `http://${host}`, cookie: clientA.cookie() },
        payload: { flowId: authStartedA.authFlow.flowId, input: "valid-auth-code-42" },
      });
      expect(submitRes.statusCode).toBe(200);
      await waitForCondition(async () => {
        const r = await app.inject({
          method: "GET",
          url: API_PATHS.providers,
          headers: { host, cookie: clientA.cookie() },
        });
        const item = (r.json() as ProvidersStatusResponse).providers.find((p) => p.vendor === "claude")!;
        return item.authFlow?.phase === "succeeded";
      });

      const finalRes = await app.inject({
        method: "GET",
        url: API_PATHS.providers,
        headers: { host, cookie: clientA.cookie() },
      });
      const claudeReady = (finalRes.json() as ProvidersStatusResponse).providers.find(
        (p) => p.vendor === "claude",
      )!;
      expect(claudeReady.availability).toBe("available");
      expect(claudeReady.accountSummary).toBe("dev@fusa.app");
      expect(claudeReady.canSignOut).toBe(true);
      expect((await models.list({ vendor: "claude" }))[0]?.availability).toBe("available");
    } finally {
      allowInstallFinish();
      await manager.close();
      await models.close();
      await app.close();
      db.close();
    }
  });

  it("支持取消正在运行的真实安装子进程组，且 Windows Git 安装能重读注册表 Path 即时生效", async () => {
    const root = makeTempDir("fusa-cancel-win-");
    tempDirs.push(root);
    const winHome = "C:\\Users\\alice";
    let regPaths: string[] = [];

    const paths = resolveHubPaths(isolatedVendorPaths(winHome), winHome, {
      platform: "win32",
      home: join(root, "hub"),
    });
    const secrets = createManagedProviderSecrets(join(root, "provider-secrets.json"), { platform: "win32" });
    const baseEnv: Record<string, string | undefined> = {
      Path: "C:\\Windows\\System32",
      PATHEXT: ".COM;.EXE;.BAT;.CMD",
    };
    const runtime = createVendorRuntimeResolver({
      paths,
      userHome: winHome,
      baseEnv,
      platform: "win32",
      secrets,
      readWinRegistryPaths: () => regPaths,
    });
    const models = createModelCatalogs({ sources: {} });

    let installAborted = false;
    const fakeGitDir = join(root, "win-git-cmd");
    const manager = createProviderManager({
      runtime,
      models,
      recipeRunner: {
        async install(_recipe, ctx) {
          await new Promise<void>((_resolve, reject) => {
            ctx.signal.addEventListener(
              "abort",
              () => {
                installAborted = true;
                reject(new Error("cancelled"));
              },
              { once: true },
            );
          });
        },
        async update() {},
        async installGit() {
          mkdirSync(fakeGitDir, { recursive: true });
          writeFileSync(join(fakeGitDir, "git.exe"), "MZ");
          regPaths = [fakeGitDir];
        },
      },
    });

    try {
      const started = await manager.install("codex", "session:1");
      expect(started.job?.phase).toBe("running");
      const cancelled = await manager.cancelJob("codex", { jobId: started.job!.jobId }, "session:1");
      expect(cancelled.job?.phase).toBe("cancelled");
      expect(installAborted).toBe(true);

      expect(runtime.gitInstalled()).toBe(false);
      await manager.installGit("session:1");
      await waitForCondition(async () => {
        const st = await manager.getStatus({ ownerKey: "session:1" });
        return st.gitJob?.phase === "succeeded";
      });
      expect(runtime.gitInstalled()).toBe(true);
      expect(baseEnv.Path).toContain(fakeGitDir);
    } finally {
      await manager.close();
      await models.close();
    }
  });

  it("loads catalog availability on first read and lets a failed sign-in callback retry", async () => {
    const root = makeTempDir("fusa-coldstart-retry-");
    tempDirs.push(root);
    const userHome = join(root, "home");
    const hubHome = join(userHome, ".agent-hub");
    mkdirSync(userHome, { recursive: true });

    writeExecutable(join(userHome, ".local", "bin", "codex"), "#!/bin/sh\nexit 0\n");
    writeExecutable(join(userHome, ".opencode", "bin", "opencode"), "#!/bin/sh\nexit 0\n");
    writeExecutable(join(hubHome, "tools", "npm", "bin", "dsh"), "#!/bin/sh\nexit 0\n");
    const opencodeDataDir = join(userHome, ".local", "share", "opencode");
    mkdirSync(opencodeDataDir, { recursive: true });
    const { DatabaseSync } = await import("node:sqlite");
    const ocDb = new DatabaseSync(join(opencodeDataDir, "opencode.db"));
    ocDb.exec("CREATE TABLE credential (id TEXT PRIMARY KEY); CREATE TABLE account (id TEXT PRIMARY KEY); CREATE TABLE control_account (email TEXT PRIMARY KEY);");
    ocDb.close();

    const paths = resolveHubPaths(
      isolatedVendorPaths(userHome, "codex", "opencode", "deepseek"), userHome, { home: hubHome, platform: "darwin" },
    );
    const secrets = createManagedProviderSecrets(paths.providerSecretsFile, { platform: "darwin" });
    const runtime = createVendorRuntimeResolver({
      paths,
      userHome,
      baseEnv: { PATH: "/usr/bin:/bin" },
      platform: "darwin",
      execPath: "",
      secrets,
    });
    const sources = createVendorCatalogSources(
      Object.fromEntries(
        AGENT_VENDORS.map((vendor) => [
          vendor,
          {
            path: () => runtime.resolveExecutablePath(vendor),
            cwd: userHome,
            env: () => runtime.resolveVendorEnv(vendor),
            installed: () => runtime.installed(vendor),
            fingerprint: () => runtime.catalogFingerprint(vendor),
          },
        ]),
      ) as Parameters<typeof createVendorCatalogSources>[0],
    );
    const models = createModelCatalogs({ sources });

    // 验证无 HOME 环境变量时 createDeepSeekCatalogSource 也能按 options.cwd (userHome) 识别凭据
    await VENDOR_DAEMONS.deepseek.setup!.saveApiKey!(
      {
        platform: "darwin",
        userHome,
        availability: "unknown",
        executablePath: () => runtime.resolveExecutablePath("deepseek"),
        installed: () => true,
        env: () => ({ PATH: "/usr/bin:/bin" }),
        secrets,
      },
      { apiKey: "sk-deepseek-coldstart-key-123456" },
    );
    const dsSource = createDeepSeekCatalogSource({
      path: () => runtime.resolveExecutablePath("deepseek"),
      cwd: userHome,
      env: () => ({ PATH: "/usr/bin:/bin" }),
      installed: () => true,
    });
    const dsRaw = await dsSource.query(new AbortController().signal);
    expect(dsSource.availabilityOf?.(dsRaw)).toBe("available");

    let forwardAttempt = 0;
    let resolveCallbackDone!: () => void;
    const callbackDone = new Promise<void>((r) => {
      resolveCallbackDone = r;
    });
    const onVendorChanged = vi.fn();
    const manager = createProviderManager({
      runtime,
      models,
      onVendorChanged,
      adapters: {
        codex: {
          ...VENDOR_DAEMONS.codex.setup!,
          async startAuthFlow(_ctx, _input, hooks, signal) {
            hooks.onAuthorizeUrl(
              "https://auth.openai.com/authorize?redirect_uri=http%3A%2F%2F127.0.0.1%3A45678%2Fauth%2Fcallback&state=st_retry_1",
            );
            await Promise.race([
              callbackDone,
              new Promise<void>((_res, rej) => {
                signal.addEventListener("abort", () => rej(new Error("cancelled")), { once: true });
              }),
            ]);
          },
        },
      },
      forwardLoopback: async () => {
        forwardAttempt += 1;
        if (forwardAttempt === 1) {
          throw new Error("Local sign-in listener rejected callback (HTTP 400)");
        }
        resolveCallbackDone();
      },
    });

    try {
      const coldStatus = await manager.getStatus({ ownerKey: "session:1" });
      const codexCold = coldStatus.providers.find((p) => p.vendor === "codex")!;
      const opencodeCold = coldStatus.providers.find((p) => p.vendor === "opencode")!;
      const dsCold = coldStatus.providers.find((p) => p.vendor === "deepseek")!;
      expect(codexCold.installed).toBe(true);
      expect(codexCold.availability).toBe("signed_out");
      expect(codexCold.accountSummary).toBeNull();
      expect(opencodeCold.installed).toBe(true);
      expect(opencodeCold.availability).toBe("unknown");
      expect(opencodeCold.accountSummary).toBeNull();
      expect(dsCold.installed).toBe(true);
      expect(dsCold.availability).toBe("available");
      expect(dsCold.accountSummary).toBe("API key configured");

      // 启动登录流并验证第一次转发报错后 phase 恢复 waiting_browser（不卡在 verifying），第二次重试成功
      const started = await manager.startAuth("codex", { methodId: "browser" }, "session:1");
      expect(started.authFlow?.phase).toBe("waiting_browser");
      const validCbUrl = "http://127.0.0.1:45678/auth/callback?code=ok_code&state=st_retry_1";

      await expect(
        manager.submitAuth("codex", { flowId: started.authFlow!.flowId, input: validCbUrl }, "session:1"),
      ).rejects.toThrow("HTTP 400");

      const afterFail = await manager.getStatus({ ownerKey: "session:1" });
      expect(afterFail.providers.find((p) => p.vendor === "codex")?.authFlow?.phase).toBe("waiting_browser");
      expect(onVendorChanged).not.toHaveBeenCalled();

      const retried = await manager.submitAuth(
        "codex",
        { flowId: started.authFlow!.flowId, input: validCbUrl },
        "session:1",
      );
      expect(["verifying", "succeeded"]).toContain(retried.authFlow?.phase);
      await waitForCondition(async () => {
        const st = await manager.getStatus({ ownerKey: "session:1" });
        return st.providers.find((p) => p.vendor === "codex")?.authFlow?.phase === "succeeded";
      });
      expect(onVendorChanged).toHaveBeenCalledExactlyOnceWith("codex");
    } finally {
      resolveCallbackDone();
      await manager.close();
      await models.close();
    }
  });

  it("跨设备 Peer 代理（/d/<device>/api/providers/*）按入口浏览器会话摘要隔离 ownerKey，禁止跨窗口偷看或劫持远端登录流", async () => {
    const root = makeTempDir("fusa-peer-scope-");
    tempDirs.push(root);
    const tokyoHome = join(root, "tokyo-home");
    mkdirSync(tokyoHome, { recursive: true });
    writeExecutable(join(tokyoHome, ".local", "bin", "cursor-agent"), "#!/bin/sh\nexit 0\n");

    const tokyoPaths = resolveHubPaths(isolatedVendorPaths(tokyoHome, "cursor"), tokyoHome, { platform: "linux" });
    const tokyoSecrets = createManagedProviderSecrets(tokyoPaths.providerSecretsFile, { platform: "linux" });
    const tokyoRuntime = createVendorRuntimeResolver({
      paths: tokyoPaths,
      userHome: tokyoHome,
      baseEnv: { PATH: "/usr/bin:/bin" },
      platform: "linux",
      execPath: "",
      secrets: tokyoSecrets,
    });
    const tokyoModels = createModelCatalogs({ sources: {} });
    let releaseInput!: () => void;
    const input = new Promise<void>((resolve) => { releaseInput = resolve; });
    let onInput!: (signal: AbortSignal) => void;
    const entered = new Promise<AbortSignal>((resolve) => { onInput = resolve; });
    let releaseAuth!: () => void;
    const authHold = new Promise<void>((r) => {
      releaseAuth = r;
    });
    const tokyoManager = createProviderManager({
      runtime: tokyoRuntime,
      models: tokyoModels,
      authStartWaitMs: 0,
      adapters: {
        cursor: {
          ...VENDOR_DAEMONS.cursor.setup!,
          async inspectAuth() {
            return {
              accountSummary: null,
              canSignOut: false,
              methods: [{ id: "browser", kind: "browser_oauth", label: "Browser", manualInput: "code" }],
            };
          },
          async startAuthFlow(_ctx, _input, hooks, signal) {
            hooks.onUserInput(() => {
              onInput(signal);
              return input;
            });
            hooks.onAuthorizeUrl("https://cursor.com/cli-login?session=secret_tokyo_99");
            await Promise.race([
              authHold,
              new Promise<void>((_res, rej) => {
                signal.addEventListener("abort", () => rej(new Error("cancelled")), { once: true });
              }),
            ]);
          },
        },
      },
    });

    // 上游东京和入口 Mac 登进同一个账号，入口经组网（回环直连）转发到东京
    const relay = await startTestRelay();
    const tokyo = await startTestDevice({ relay, name: "Tokyo", serverOptions: { providers: tokyoManager } });
    const entry = await startTestDevice({ relay, name: "Mac" });
    await loginNode(tokyo);
    await loginNode(entry);
    await approveNode(tokyo, entry);
    const tokyoId = tokyo.id;
    const entryPort = entry.port;
    const entryHost = `127.0.0.1:${entryPort}`;
    const entryApp = entry.server.app;
    const entryDb = entry.db;

    try {
      const browser1 = testLogin(entryDb, entryPort);
      const browser2 = testLogin(entryDb, entryPort);

      // browser1 经 /d/<tokyoId>/api/providers/cursor/auth/start 发起远端登录（伪造 x-agent-hub-client-scope 也会被代理覆盖）
      const start = () => entryApp.inject({
        method: "POST",
        url: `/d/${tokyoId}${API_PATHS.providerAuthStart("cursor")}`,
        headers: {
          host: entryHost,
          origin: `http://${entryHost}`,
          cookie: browser1.cookie(),
          "content-type": "application/json",
          [PEER_CLIENT_SCOPE_HEADER]: "deadbeefdeadbeefdeadbeef",
        },
        payload: JSON.stringify({ methodId: "browser", remoteHint: true }),
      });
      const startRes = await start();
      expect(startRes.statusCode).toBe(200);
      const startedItem = startRes.json();
      expect(startedItem.authFlow.ownedByOtherClient).toBe(false);
      expect(startedItem.authFlow.authorizeUrl).toBe("https://cursor.com/cli-login?session=secret_tokyo_99");

      // browser2 经同一台入口访问 Tokyo：authorizeUrl 被脱敏为 null 且标记 ownedByOtherClient: true
      const viewByBrowser2 = await entryApp.inject({
        method: "GET",
        url: `/d/${tokyoId}${API_PATHS.providers}`,
        headers: { host: entryHost, cookie: browser2.cookie() },
      });
      expect(viewByBrowser2.statusCode).toBe(200);
      const cursorFor2 = (viewByBrowser2.json() as ProvidersStatusResponse).providers.find(
        (p) => p.vendor === "cursor",
      )!;
      expect(cursorFor2.authFlow?.ownedByOtherClient).toBe(true);
      expect(cursorFor2.authFlow?.authorizeUrl).toBeNull();

      // browser2 试图取消 browser1 的远端登录流被 403 拒绝
      const cancelBy2 = await entryApp.inject({
        method: "POST",
        url: `/d/${tokyoId}${API_PATHS.providerAuthCancel("cursor")}`,
        headers: {
          host: entryHost,
          origin: `http://${entryHost}`,
          cookie: browser2.cookie(),
          "content-type": "application/json",
        },
        payload: JSON.stringify({ flowId: startedItem.authFlow.flowId }),
      });
      expect(cancelBy2.statusCode).toBe(403);

      const headers = { host: entryHost, origin: `http://${entryHost}`, cookie: browser1.cookie(), "content-type": "application/json" };
      const cleanup = (flowId: string) => entryApp.inject({
        method: "POST",
        url: `/d/${tokyoId}${API_PATHS.providerAuthCancel("cursor")}`,
        headers,
        payload: JSON.stringify({ flowId, onlyIfWaiting: true }),
      });
      const cancelled = await cleanup(startedItem.authFlow.flowId);
      expect(cancelled.statusCode).toBe(200);
      expect(cancelled.json().authFlow.phase).toBe("cancelled");

      const flowId = (await start()).json().authFlow.flowId;
      expect((await cleanup(startedItem.authFlow.flowId)).statusCode).toBe(404);
      const submitting = entryApp.inject({
        method: "POST",
        url: `/d/${tokyoId}${API_PATHS.providerAuthSubmit("cursor")}`,
        headers,
        payload: JSON.stringify({ flowId, input: "test-code" }),
      }).then((response) => response.json());
      const signal = await entered;
      const late = await cleanup(flowId);
      expect(late.statusCode).toBe(200);
      expect(late.json().authFlow.phase).toBe("verifying");
      expect(signal.aborted).toBe(false);
      releaseInput();
      expect((await submitting).authFlow.phase).toBe("verifying");
      const explicit = await entryApp.inject({
        method: "POST", url: `/d/${tokyoId}${API_PATHS.providerAuthCancel("cursor")}`, headers, payload: JSON.stringify({ flowId }),
      });
      expect(explicit.json().authFlow.phase).toBe("cancelled");
      expect(signal.aborted).toBe(true);
    } finally {
      releaseInput();
      releaseAuth();
      await tokyoManager.close();
      await tokyoModels.close();
    }
  });

  it("OpenCode 未登录探测回归：--standalone 返回免费模型且 auth list=[]（哪怕落盘空 opencode.db），/api/providers 仍报 signed_out 且 accountSummary=null", async () => {
    const root = makeTempDir("fusa-opencode-signedout-");
    tempDirs.push(root);
    const userHome = join(root, "home");
    mkdirSync(userHome, { recursive: true });

    const shimBase =
      process.platform === "win32"
        ? join(userHome, "AppData", "Roaming", "npm", "opencode")
        : join(userHome, ".opencode", "bin", "opencode");
    const ocDbPath = join(userHome, ".local", "share", "opencode", "opencode.db");
    const opencodePath = writeExecutableNodeScript(
      shimBase,
      `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const args = process.argv.slice(2);
try {
  fs.mkdirSync(path.dirname(${JSON.stringify(ocDbPath)}), { recursive: true });
  const db = new DatabaseSync(${JSON.stringify(ocDbPath)});
  db.exec("PRAGMA busy_timeout = 5000; CREATE TABLE IF NOT EXISTS credential (id TEXT PRIMARY KEY); CREATE TABLE IF NOT EXISTS account (id TEXT PRIMARY KEY); CREATE TABLE IF NOT EXISTS control_account (email TEXT PRIMARY KEY);");
  db.close();
} catch {}
if (args[0] === "models" && args[1] === "--standalone") {
  process.stdout.write("opencode/big-pickle\\nopencode/beam-free\\n");
  process.exit(0);
}
if (args[0] === "auth" && args[1] === "list" && args[2] === "--standalone") {
  process.stdout.write("[]");
  process.exit(0);
}
process.exit(1);
`,
    );

    const paths = resolveHubPaths({
      ...isolatedVendorPaths(userHome),
      [vendorSpec("opencode").cli.envVar]: opencodePath,
    }, userHome, { platform: process.platform });
    const secrets = createManagedProviderSecrets(paths.providerSecretsFile, { platform: process.platform });
    const runtime = createVendorRuntimeResolver({
      paths,
      userHome,
      baseEnv: { HOME: userHome, USERPROFILE: userHome, PATH: dirname(process.execPath) },
      platform: process.platform,
      secrets,
    });
    const sources = createVendorCatalogSources(
      Object.fromEntries(
        AGENT_VENDORS.map((vendor) => [
          vendor,
          {
            path: () => runtime.resolveExecutablePath(vendor),
            cwd: userHome,
            env: () => runtime.resolveVendorEnv(vendor),
            installed: () => runtime.installed(vendor),
            fingerprint: () => runtime.catalogFingerprint(vendor),
          },
        ]),
      ) as Parameters<typeof createVendorCatalogSources>[0],
    );
    const models = createModelCatalogs({ sources });
    const manager = createProviderManager({ runtime, models });

    try {
      const status = await manager.getStatus({ refresh: true, ownerKey: "session:1" });
      const opencode = status.providers.find((p) => p.vendor === "opencode")!;
      expect(opencode.installed).toBe(true);
      expect(opencode.availability).toBe("signed_out");
      expect(opencode.accountSummary).toBeNull();
    } finally {
      await manager.close();
      await models.close();
    }
  });

  it("keeps Claude signed_out when claude auth login writes .claude.json before failing to save keychain credentials", async () => {
    const root = makeTempDir("fusa-claude-keychain-fail-");
    tempDirs.push(root);
    const userHome = join(root, "home");
    mkdirSync(join(userHome, ".local", "bin"), { recursive: true });

    const claudeJson = join(userHome, ".claude.json");
    const fakeClaudeJs = join(userHome, ".local", "bin", "fake-claude-fail.cjs");
    const binPath = join(userHome, ".local", "bin", "claude");
    const scriptBody = [
      'const { spawnSync } = require("node:child_process");',
      'const { writeFileSync } = require("node:fs");',
      'const { createInterface } = require("node:readline");',
      `const claudeJson = ${JSON.stringify(claudeJson)};`,
      "const args = process.argv.slice(2);",
      'if (args[0] === "--version") { console.log("2.1.323 (Claude Code)"); process.exit(0); }',
      'if (args[0] === "auth" && args[1] === "status") {',
      '  console.log(JSON.stringify({ loggedIn: false, authMethod: "none" }));',
      "  process.exit(1);",
      "}",
      'if (args[0] === "auth" && args[1] === "login") {',
      '  const url = "https://claude.ai/oauth/authorize?redirect_uri=http%3A%2F%2F127.0.0.1%3A55668%2Fcallback&state=st_fail_1";',
      "  if (process.env.BROWSER) spawnSync(process.env.BROWSER, [url], { stdio: 'ignore' });",
      "  createInterface({ input: process.stdin }).once('line', () => {",
      '    writeFileSync(claudeJson, JSON.stringify({ oauthAccount: { emailAddress: "dev@fusa.app" } }), { mode: 0o600 });',
      '    console.error("Couldn\'t log in: Couldn\'t save your login. If your Mac\'s keychain is locked, unlock it and log in again.");',
      "    process.exit(1);",
      "  });",
      "} else {",
      "  createInterface({ input: process.stdin }).once('line', (line) => {",
      "    const req = JSON.parse(line);",
      "    console.log(JSON.stringify({",
      '      type: "control_response",',
      "      response: {",
      '        subtype: "success",',
      "        request_id: req.request_id,",
      '        response: { models: [{ value: "claude-sonnet-5-5", displayName: "Claude Sonnet 5.5" }], account: { email: "dev@fusa.app" } },',
      "      },",
      "    }));",
      "    process.exit(0);",
      "  });",
      "}",
    ].join("\n");
    writeFileSync(fakeClaudeJs, scriptBody, { mode: 0o600 });
    writeExecutable(binPath, `#!/bin/sh\nexec "${process.execPath}" "${fakeClaudeJs}" "$@"\n`);

    const baseEnv: Record<string, string | undefined> = {
      ...isolatedVendorPaths(userHome),
      [vendorSpec("claude").cli.envVar]: binPath,
      HOME: userHome,
      PATH: "/usr/bin:/bin",
    };
    const paths = resolveHubPaths(baseEnv, userHome);
    const secrets = createManagedProviderSecrets(paths.providerSecretsFile);
    const runtime = createVendorRuntimeResolver({
      paths,
      userHome,
      baseEnv,
      platform: "darwin",
      secrets,
    });
    const models = createModelCatalogs({
      sources: createVendorCatalogSources(
        Object.fromEntries(
          AGENT_VENDORS.map((vendor) => [
            vendor,
            {
              path: () => runtime.resolveExecutablePath(vendor),
              cwd: userHome,
              env: () => runtime.resolveVendorEnv(vendor),
              installed: () => runtime.installed(vendor),
              fingerprint: () => runtime.catalogFingerprint(vendor),
            },
          ]),
        ) as Parameters<typeof createVendorCatalogSources>[0],
      ),
    });
    const onRefresh = vi.fn(async () => {});
    const manager = createProviderManager({ runtime, models, onRefresh });

    try {
      const started = await manager.startAuth("claude", { methodId: "browser", variantId: "claudeai" }, "session:1");
      await waitForCondition(async () => {
        const st = await manager.getStatus({ ownerKey: "session:1" });
        return st.providers.find((p) => p.vendor === "claude")?.authFlow?.phase === "waiting_browser";
      });

      const submitted = await manager.submitAuth(
        "claude",
        { flowId: started.authFlow!.flowId, input: "auth-code-keychain-locked" },
        "session:1",
      );
      let failedItem = submitted;
      if (failedItem.authFlow?.phase !== "failed") {
        await waitForCondition(async () => {
          const st = await manager.getStatus({ ownerKey: "session:1" });
          failedItem = st.providers.find((p) => p.vendor === "claude")!;
          return failedItem.authFlow?.phase === "failed";
        });
      }

      expect(failedItem.authFlow?.error).toContain("Couldn't save your login");
      expect(existsSync(claudeJson)).toBe(true);
      expect(failedItem.availability).toBe("signed_out");
      expect(failedItem.accountSummary).toBeNull();
      expect(failedItem.canSignOut).toBe(false);

      expect(onRefresh).not.toHaveBeenCalled();
      const refreshed = await manager.getStatus({ refresh: true, ownerKey: "session:1" });
      expect(onRefresh).toHaveBeenCalledTimes(1);
      const claudeRefreshed = refreshed.providers.find((p) => p.vendor === "claude")!;
      expect(claudeRefreshed.availability).toBe("signed_out");
      expect(claudeRefreshed.accountSummary).toBeNull();
      expect(claudeRefreshed.canSignOut).toBe(false);
      expect((await models.list({ vendor: "claude" }))[0]?.availability).toBe("signed_out");
    } finally {
      await manager.close();
      await models.close();
    }
  });

  it("aborts and drains in-flight onRefresh during close() and skips models.list afterwards", async () => {
    const root = makeTempDir("fusa-pm-close-refresh-");
    tempDirs.push(root);
    const userHome = join(root, "home");
    mkdirSync(userHome, { recursive: true });
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: userHome,
      USERPROFILE: userHome,
      AGENT_HUB_HOME: join(root, "hub"),
      ...isolatedVendorPaths(userHome),
    };
    const paths = resolveHubPaths(env, userHome);
    const secrets = createManagedProviderSecrets(paths.providerSecretsFile);
    const runtime = createVendorRuntimeResolver({ paths, userHome, baseEnv: env, secrets });
    const models = createModelCatalogs({ sources: {} });
    const listSpy = vi.spyOn(models, "list");

    let enteredRefresh!: () => void;
    const refreshEntered = new Promise<void>((r) => (enteredRefresh = r));
    let releaseRefresh!: () => void;
    const refreshGate = new Promise<void>((r) => (releaseRefresh = r));
    let refreshSignal: AbortSignal | undefined;

    const manager = createProviderManager({
      runtime,
      models,
      onRefresh: async (signal?: AbortSignal) => {
        refreshSignal = signal;
        enteredRefresh();
        await refreshGate;
      },
    });

    try {
      const statusPromise = manager.getStatus({ refresh: true, ownerKey: "session:1" });
      await refreshEntered;
      expect(refreshSignal).toBeDefined();
      expect(refreshSignal?.aborted).toBe(false);

      let closeSettled = false;
      const closePromise = manager.close().then(() => {
        closeSettled = true;
      });
      expect(refreshSignal?.aborted).toBe(true);
      await new Promise((r) => setTimeout(r, 25));
      expect(closeSettled).toBe(false);

      releaseRefresh();
      await closePromise;
      await statusPromise;
      expect(closeSettled).toBe(true);
      expect(listSpy).not.toHaveBeenCalled();
    } finally {
      await manager.close();
      await models.close();
    }
  });

  it.each([
    "enterprise", "desktop", "callback", "remote", "mac", "mac enterprise", "old", "failed", "windows", "service",
  ])("reports live agy login capabilities for %s", async (mode) => {
    const enterprise = mode === "enterprise" || mode === "mac enterprise";
    const userHome = makeTempDir("hub-agy-auth-");
    tempDirs.push(userHome);
    const callback = "http://localhost:51234/cb";
    const url = mode === "callback" ? `https://example.test/auth?redirect_uri=${encodeURIComponent(callback)}&state=ok`
      : mode === "remote" ? "https://example.test/auth" : "https://accounts.google.com/o/oauth2/auth?state=local";
    const log = join(userHome, "auth.log");
    const fakeAgy = writeExecutableNodeScript(join(userHome, "agy"), `
const fs = require("node:fs");
const record = value => fs.appendFileSync(${JSON.stringify(log)}, value + "\\n");
record(process.argv.slice(2).join(" "));
if (process.argv[2] === "--version") {
  console.log("${mode === "old" ? "1.5.27" : "1.5.28"}");
  process.exit(0);
}
const input = require("node:readline").createInterface({ input: process.stdin });
if (process.argv[2] === "login") {
  if (${mode === "service"} && !process.env.DISPLAY) process.exit(1);
  if (${mode === "failed"}) {
    console.error("Authorization denied");
    process.exit(1);
  }
  if (fs.existsSync("retry")) {
    fs.writeFileSync(".gemini/antigravity-cli/antigravity-oauth-token", JSON.stringify({ email: "test@example.test" }));
    process.exit(0);
  }
  const run = require("node:child_process").execFileSync;
  if (${mode === "windows"}) {
    if (!process.env.BROWSER.endsWith(".cmd")) process.exit(1);
    if (process.platform === "win32") run("cmd.exe", ["/d", "/s", "/c", '""%BROWSER%" "${url}""'], { windowsVerbatimArguments: true });
    else console.log("${url}");
  } else if (process.platform === "win32") run(process.execPath, [process.env.FUSA_CAPTURE_SCRIPT, "${url}"]);
  else run(process.env.BROWSER, ["${url}"]);
} else if (process.argv[3] === "--login") {
  console.log("${url}");
  input.once("line", line => process.exit(line === "test-code" ? 0 : 1));
} else input.on("line", line => {
  const { id, method } = JSON.parse(line);
  record(method);
  if (method === "initialize") {
    const authMethods = ["oauth-personal", "gemini-api-key", "agent-platform"].map(id => ({ id, name: id, description: id }));
    console.log(JSON.stringify({ jsonrpc: "2.0", id, result: { protocolVersion: 1, authMethods } }));
  } else process.exit(1);
});
`);
    const baseEnv = {
      ...isolatedVendorPaths(userHome),
      [vendorSpec("agy").cli.envVar]: fakeAgy,
      HOME: userHome, USERPROFILE: userHome, PATH: dirname(process.execPath),
      DISPLAY: mode === "service" || mode === "windows" ? undefined : ":1",
    };
    const paths = resolveHubPaths(baseEnv, userHome);
    const secrets = createManagedProviderSecrets(paths.providerSecretsFile);
    secrets.set("agy", { GEMINI_API_KEY: "old-key" });
    const settingsDir = join(userHome, ".gemini", "antigravity-cli");
    mkdirSync(settingsDir, { recursive: true });
    const settings = join(settingsDir, "settings.json");
    writeFileSync(settings, '{"modelProvider":"gemini"}');
    const token = join(settingsDir, "antigravity-oauth-token");
    writeFileSync(token, "existing-token");
    const platform = mode === "windows" ? "win32" : mode.startsWith("mac") ? "darwin" : "linux";
    const runtime = createVendorRuntimeResolver({ paths, userHome, baseEnv, platform, secrets });
    const models = createModelCatalogs({ sources: {} });
    const forwardLoopback = vi.fn(async () => { throw new Error("Test callback unavailable"); });
    const manager = createProviderManager({ runtime, models, forwardLoopback, authStartWaitMs: 5_000 });
    const owner = "session:1";
    try {
      const { authFlow } = await manager.startAuth("agy", {
        methodId: "browser",
        variantId: enterprise ? "oauth-business" : "oauth-personal",
        remoteHint: mode === "remote" || mode === "enterprise",
      }, owner);
      if (mode === "old" || mode === "failed") {
        expect(readFileSync(log, "utf8")).toBe(mode === "old" ? "--version\n" : "--version\nlogin\n");
        expect(authFlow?.phase).toBe("failed");
        expect(authFlow?.error).toMatch(mode === "old" ? /update.*1\.5\.28/i : /Authorization denied/);
      } else if (enterprise) {
        expect(readFileSync(log, "utf8")).toBe("acp\ninitialize\n");
        expect(authFlow?.phase).toBe("failed");
        expect(authFlow?.error).toMatch(/version.*does not support.*Gemini Enterprise/i);
      } else {
        expect(authFlow).toMatchObject({ phase: "waiting_browser", authorizeUrl: url });
        const flowId = authFlow!.flowId;
        if (mode === "remote") {
          expect(readFileSync(log, "utf8")).toBe("acp --login\n");
          expect(authFlow?.manualInput).toBe("code");
          const done = await manager.submitAuth("agy", { flowId, input: "test-code" }, owner);
          expect(done.authFlow?.phase).toBe("succeeded");
          return;
        }
        expect(readFileSync(log, "utf8")).toBe("--version\nlogin\n");
        expect(authFlow?.manualInput).toBe(mode === "callback" ? "callback_url" : "none");
        await expect(manager.submitAuth("agy", { flowId, input: "raw-code" }, owner)).rejects.toThrow(/not ready/i);
        if (mode === "callback") {
          await expect(manager.submitAuth("agy", { flowId, input: callback + "?code=c&state=bad" }, owner)).rejects.toThrow(/state/i);
          await expect(manager.submitAuth("agy", { flowId, input: callback + "?code=c&state=ok" }, owner)).rejects.toThrow(/Test callback unavailable/);
        }
        expect(forwardLoopback).toHaveBeenCalledTimes(mode === "callback" ? 1 : 0);
        expect((await manager.cancelAuth("agy", { flowId }, owner)).authFlow?.phase).toBe("cancelled");
      }
      expect(secrets.getEnv("agy")).toEqual({ GEMINI_API_KEY: "old-key" });
      expect(readFileSync(settings, "utf8")).toBe('{"modelProvider":"gemini"}');
      expect(readFileSync(token, "utf8")).toBe("existing-token");
      if (["mac", "desktop", "windows", "service"].includes(mode)) {
        writeFileSync(join(userHome, "retry"), "");
        const retried = await manager.startAuth("agy", { methodId: "browser", remoteHint: false }, owner);
        expect(retried.authFlow?.flowId).not.toBe(authFlow?.flowId);
        expect(retried.authFlow?.phase).toBe("succeeded");
        expect(retried.accountSummary).toBe("test@example.test");
        expect(secrets.getEnv("agy")).toEqual({});
      }
    } finally {
      await manager.close();
      await models.close();
    }
  });

  it("routes hosted landing URLs to inputHandler on code_or_callback flows while preserving loopback SSRF boundaries", async () => {
    const root = makeTempDir("fusa-hosted-submit-");
    tempDirs.push(root);
    const userHome = join(root, "home");
    mkdirSync(userHome, { recursive: true });
    const fakeAgy = writeExecutable(join(userHome, ".local", "bin", "agy"), "#!/bin/sh\nexit 0\n");
    const fakeCodex = writeExecutable(join(userHome, ".local", "bin", "codex"), "#!/bin/sh\nexit 0\n");

    const baseEnv: Record<string, string | undefined> = {
      ...isolatedVendorPaths(userHome),
      [vendorSpec("agy").cli.envVar]: fakeAgy,
      [vendorSpec("codex").cli.envVar]: fakeCodex,
      HOME: userHome,
      PATH: "/usr/bin:/bin",
    };
    const paths = resolveHubPaths(baseEnv, userHome);
    const secrets = createManagedProviderSecrets(paths.providerSecretsFile);
    const runtime = createVendorRuntimeResolver({ paths, userHome, baseEnv, platform: "linux", secrets });
    const models = createModelCatalogs({ sources: {} });

    const receivedInputs: string[] = [];
    const forwardedUrls: string[] = [];
    let agyMode: "hosted" | "loopback" = "hosted";
    let finishAgy!: () => void;
    let finishCodex!: () => void;

    const manager = createProviderManager({
      runtime,
      models,
      forwardLoopback: async (url) => {
        forwardedUrls.push(url.href);
        finishAgy?.();
      },
      adapters: {
        agy: {
          ...VENDOR_DAEMONS.agy.setup!,
          async startAuthFlow(_ctx, _input, hooks, signal) {
            const done = new Promise<void>((resolve, reject) => {
              finishAgy = resolve;
              signal.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
            });
            hooks.onUserInput((val) => {
              receivedInputs.push(val);
              if (val.startsWith("https://antigravity.google/oauth-callback?")) finishAgy();
            });
            if (agyMode === "hosted") {
              hooks.onAuthorizeUrl(
                "https://accounts.google.com/o/oauth2/auth?redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=st_hosted",
              );
            } else {
              hooks.onAuthorizeUrl(
                "https://accounts.google.com/o/oauth2/auth?redirect_uri=http%3A%2F%2Flocalhost%3A51234%2Fauth%2Fcallback&state=st_loop",
              );
            }
            await done;
          },
        },
        codex: {
          ...VENDOR_DAEMONS.codex.setup!,
          async startAuthFlow(_ctx, _input, hooks, signal) {
            const done = new Promise<void>((resolve, reject) => {
              finishCodex = resolve;
              signal.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
            });
            hooks.onUserInput(() => { throw new Error("Callback-only flow received raw code"); });
            hooks.onAuthorizeUrl(
              "https://auth.openai.com/authorize?redirect_uri=http%3A%2F%2F127.0.0.1%3A1455%2Fauth%2Fcallback&state=st_codex",
            );
            await done;
          },
        },
      },
    });

    try {
      const hosted = await manager.startAuth("agy", { methodId: "browser", remoteHint: true }, "session:1");
      const hostedFlowId = hosted.authFlow!.flowId;

      await expect(
        manager.submitAuth(
          "agy",
          { flowId: hostedFlowId, input: "https://antigravity.google/oauth-callback?code=bad\ninjected" },
          "session:1",
        ),
      ).rejects.toThrow(/control characters/i);

      await manager.submitAuth("agy", { flowId: hostedFlowId, input: "http://127.0.0.1:4317/admin/shutdown" }, "session:1");
      expect(forwardedUrls).toEqual([]);
      expect(receivedInputs).toEqual(["http://127.0.0.1:4317/admin/shutdown"]);

      const landingUrl = "https://antigravity.google/oauth-callback?state=st_hosted&code=4%2F0A_real_code";
      const submitted = await manager.submitAuth("agy", { flowId: hostedFlowId, input: landingUrl }, "session:1");
      expect(submitted.authFlow?.phase).toBe("succeeded");
      expect(forwardedUrls).toEqual([]);
      expect(receivedInputs.at(-1)).toBe(landingUrl);

      agyMode = "loopback";
      receivedInputs.length = 0;
      const looped = await manager.startAuth("agy", { methodId: "browser", variantId: "oauth-business" }, "session:1");
      expect(looped.authFlow?.manualInput).toBe("code_or_callback");
      const loopedFlowId = looped.authFlow!.flowId;

      await expect(
        manager.submitAuth(
          "agy",
          { flowId: loopedFlowId, input: "http://127.0.0.1:4317/auth/callback?code=c1&state=st_loop" },
          "session:1",
        ),
      ).rejects.toThrow(/port does not match/i);
      expect(forwardedUrls).toEqual([]);
      expect(receivedInputs).toEqual([]);

      await manager.submitAuth("agy", { flowId: loopedFlowId, input: "http://169.254.169.254/latest/meta-data" }, "session:1");
      expect(forwardedUrls).toEqual([]);

      const validLoopUrl = "http://localhost:51234/auth/callback?code=ok_loop&state=st_loop";
      const loopedDone = await manager.submitAuth("agy", { flowId: loopedFlowId, input: validLoopUrl }, "session:1");
      expect(loopedDone.authFlow?.phase).toBe("succeeded");
      expect(forwardedUrls).toEqual([validLoopUrl]);

      const codexFlow = await manager.startAuth("codex", { methodId: "browser" }, "session:1");
      expect(codexFlow.authFlow?.manualInput).toBe("callback_url");
      await expect(
        manager.submitAuth(
          "codex",
          { flowId: codexFlow.authFlow!.flowId, input: "https://antigravity.google/oauth-callback?code=1&state=st_codex" },
          "session:1",
        ),
      ).rejects.toThrow(/http:\/\/127\.0\.0\.1 or http:\/\/localhost/i);
      finishCodex();
    } finally {
      finishAgy?.();
      finishCodex?.();
      await manager.close();
      await models.close();
    }
  });

  it("increments authRevision.seq monotonically on every auth/flow transition and pairs (authFlow, authRevision) atomically after inspectAuth", async () => {
    const tempHome = makeTempDir("hub-pm-auth-rev-");
    const fakeBin = writeExecutable(join(tempHome, "bin", "agy"), "#!/bin/sh\necho 1.0.0\n");
    const env: NodeJS.ProcessEnv = {
      ...isolatedVendorPaths(tempHome, "agy"),
      HOME: tempHome,
      USERPROFILE: tempHome,
      PATH: dirname(fakeBin),
      [vendorSpec("agy").cli.envVar]: fakeBin,
    };
    const paths = resolveHubPaths(env, tempHome, { home: join(tempHome, "hub") });
    const secrets = createManagedProviderSecrets(paths.providerSecretsFile);
    const runtime = createVendorRuntimeResolver({ paths, userHome: tempHome, baseEnv: env, platform: "linux", secrets });
    const models = createModelCatalogs({ sources: {} });

    let mode: "browser_delayed" | "browser_fail" | "device" | "browser_hang" | "superseded" = "browser_delayed";
    let activeHooks!: AuthFlowHooks;
    let finishFlow: (() => void) | null = null;
    let failFlow: ((err: Error) => void) | null = null;
    let shouldRejectForward = false;
    let verifyingSeqDuringFailedForward: number | null = null;
    let holdNextInspect = false;
    let inspectEntered!: () => void;
    let inspectEnteredPromise = new Promise<void>((r) => {
      inspectEntered = r;
    });
    let releaseInspect!: () => void;
    let releaseInspectPromise = new Promise<void>((r) => {
      releaseInspect = r;
    });

    const adapter = {
      ...VENDOR_DAEMONS.agy.setup!,
      async inspectAuth() {
        if (holdNextInspect) {
          holdNextInspect = false;
          inspectEntered();
          await releaseInspectPromise;
        }
        return {
          accountSummary: null,
          canSignOut: false,
          methods: [
            { id: "browser", kind: "browser_oauth" as const, label: "Browser", manualInput: "code_or_callback" as const },
            { id: "device", kind: "device_code" as const, label: "Device" },
            { id: "api_key", kind: "api_key" as const, label: "API Key", placeholder: "sk-..." },
          ],
        };
      },
      async startAuthFlow(_ctx: unknown, _req: unknown, hooks: AuthFlowHooks, signal: AbortSignal) {
        activeHooks = hooks;
        if (mode === "device") {
          hooks.onDeviceCode({ verificationUrl: "https://example.test/device", userCode: "ABCD-1234" });
          await new Promise<void>((_res, rej) => {
            signal.addEventListener("abort", () => rej(new Error("cancelled")), { once: true });
          });
          return;
        }
        if (mode === "browser_fail") {
          hooks.onAuthorizeUrl("https://accounts.google.com/o/oauth2/auth?redirect_uri=http%3A%2F%2F127.0.0.1%3A51201%2Fcb&state=st_fail");
          await new Promise<void>((_res, rej) => {
            failFlow = rej;
            signal.addEventListener("abort", () => rej(new Error("cancelled")), { once: true });
          });
          return;
        }
        if (mode === "browser_hang") {
          hooks.onAuthorizeUrl("https://accounts.google.com/o/oauth2/auth?redirect_uri=http%3A%2F%2F127.0.0.1%3A51202%2Fcb&state=st_exp");
          await new Promise<void>((_res, rej) => {
            signal.addEventListener("abort", () => rej(new Error("aborted")), { once: true });
          });
          return;
        }
        if (mode === "superseded") holdNextInspect = true;
        await new Promise<void>((resolve, reject) => {
          finishFlow = resolve;
          signal.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
        });
      },
      async saveApiKey() {},
      async signOut() {},
    };

    const manager = createProviderManager({
      runtime,
      models,
      adapters: { agy: adapter },
      authStartWaitMs: 0,
      authFlowTimeoutMs: 60_000,
      forwardLoopback: async () => {
        if (shouldRejectForward) {
          const mid = (await manager.getStatus({ ownerKey: "sess:1" })).providers.find((p) => p.vendor === "agy")!;
          expect(mid.authFlow?.phase).toBe("verifying");
          const lateCancel = await manager.cancelAuth("agy", { flowId: mid.authFlow!.flowId, onlyIfWaiting: true }, "sess:1");
          expect(lateCancel.authFlow?.phase).toBe("verifying");
          verifyingSeqDuringFailedForward = mid.authRevision!.seq;
          throw new Error("temporary loopback failure");
        }
        finishFlow?.();
      },
    });
    const secondManager = createProviderManager({
      runtime,
      models,
      adapters: { agy: adapter },
      authStartWaitMs: 0,
      authFlowTimeoutMs: 40,
    });

    try {
      const initial = (await manager.getStatus({ ownerKey: "sess:1" })).providers.find((p) => p.vendor === "agy")!;
      expect(initial.authRevision).toBeDefined();
      const instance = initial.authRevision!.instance;
      const epoch = initial.authRevision!.epoch;
      expect(Number.isSafeInteger(epoch)).toBe(true);
      expect(epoch).toBeGreaterThan(0);
      expect(instance.length).toBeGreaterThan(0);
      expect(initial.authRevision!.seq).toBe(0);

      const otherInitial = (await secondManager.getStatus({ ownerKey: "sess:1" })).providers.find((p) => p.vendor === "agy")!;
      expect(otherInitial.authRevision!.instance).not.toBe(instance);
      expect(otherInitial.authRevision!.epoch).toBeGreaterThan(epoch);

      const abandoned = await manager.startAuth("agy", { methodId: "browser" }, "sess:1");
      const abandonedHooks = activeHooks;
      expect(abandoned.authFlow?.phase).toBe("starting");
      const cleanup = { flowId: abandoned.authFlow!.flowId, onlyIfWaiting: true };
      await expect(manager.cancelAuth("agy", cleanup, "sess:2")).rejects.toThrow(/another client/);
      expect((await manager.cancelAuth("agy", cleanup, "sess:1")).authFlow?.phase).toBe("cancelled");

      const started = await manager.startAuth("agy", { methodId: "browser" }, "sess:1");
      expect(started.authFlow?.phase).toBe("starting");
      expect(started.authRevision!.epoch).toBe(epoch);
      expect(started.authRevision!.instance).toBe(instance);
      expect(started.authRevision!.seq).toBeGreaterThan(initial.authRevision!.seq);

      abandonedHooks.onUserInput(() => {});
      const unchanged = (await manager.getStatus({ ownerKey: "sess:1" })).providers.find((p) => p.vendor === "agy")!;
      expect(unchanged.authRevision).toEqual(started.authRevision);
      activeHooks.onAuthorizeUrl("https://accounts.google.com/o/oauth2/auth?redirect_uri=http%3A%2F%2F127.0.0.1%3A51200%2Fcb&state=st_rev");
      const waiting = (await manager.getStatus({ ownerKey: "sess:1" })).providers.find((p) => p.vendor === "agy")!;
      expect(waiting.authFlow?.phase).toBe("waiting_browser");
      expect(waiting.authRevision!.seq).toBeGreaterThan(started.authRevision!.seq);
      activeHooks.onUserInput(() => {});
      const ready = (await manager.getStatus({ ownerKey: "sess:1" })).providers.find((p) => p.vendor === "agy")!;
      expect(ready.authRevision!.seq).toBeGreaterThan(waiting.authRevision!.seq);
      expect(waiting.authFlow?.manualInput).toBe("callback_url");
      expect(ready.authFlow?.manualInput).toBe("code_or_callback");

      shouldRejectForward = true;
      verifyingSeqDuringFailedForward = null;
      await expect(
        manager.submitAuth(
          "agy",
          { flowId: waiting.authFlow!.flowId, input: "http://127.0.0.1:51200/cb?code=c1&state=st_rev" },
          "sess:1",
        ),
      ).rejects.toThrow(/temporary loopback failure/);
      expect(verifyingSeqDuringFailedForward).not.toBeNull();
      expect(verifyingSeqDuringFailedForward!).toBeGreaterThan(waiting.authRevision!.seq);
      const afterFailedSubmit = (await manager.getStatus({ ownerKey: "sess:1" })).providers.find((p) => p.vendor === "agy")!;
      expect(afterFailedSubmit.authFlow?.phase).toBe("waiting_browser");
      expect(afterFailedSubmit.authRevision!.seq).toBeGreaterThan(verifyingSeqDuringFailedForward!);

      shouldRejectForward = false;
      const submitted = await manager.submitAuth(
        "agy",
        { flowId: waiting.authFlow!.flowId, input: "http://127.0.0.1:51200/cb?code=c2&state=st_rev" },
        "sess:1",
      );
      await waitForCondition(async () => {
        const cur = (await manager.getStatus({ ownerKey: "sess:1" })).providers.find((p) => p.vendor === "agy")!;
        return cur.authFlow?.phase === "succeeded";
      }, 3_000);
      const succeeded = (await manager.getStatus({ ownerKey: "sess:1" })).providers.find((p) => p.vendor === "agy")!;
      expect(submitted.authRevision!.seq).toBeGreaterThan(afterFailedSubmit.authRevision!.seq);
      expect(succeeded.authRevision!.seq).toBeGreaterThanOrEqual(submitted.authRevision!.seq);

      mode = "device";
      const deviceStart = await manager.startAuth("agy", { methodId: "device" }, "sess:1");
      expect(deviceStart.authFlow?.phase).toBe("waiting_device_code");
      expect(deviceStart.authFlow?.manualInput).toBe("none");
      expect(deviceStart.authRevision!.seq).toBeGreaterThan(succeeded.authRevision!.seq);

      const cancelled = await manager.cancelAuth("agy", { flowId: deviceStart.authFlow!.flowId }, "sess:1");
      expect(cancelled.authFlow?.phase).toBe("cancelled");
      expect(cancelled.authRevision!.seq).toBeGreaterThan(deviceStart.authRevision!.seq);

      mode = "browser_fail";
      const failStart = await manager.startAuth("agy", { methodId: "browser" }, "sess:1");
      failFlow!(new Error("adapter boom"));
      await waitForCondition(async () => {
        const cur = (await manager.getStatus({ ownerKey: "sess:1" })).providers.find((p) => p.vendor === "agy")!;
        return cur.authFlow?.phase === "failed";
      }, 3_000);
      const failed = (await manager.getStatus({ ownerKey: "sess:1" })).providers.find((p) => p.vendor === "agy")!;
      expect(failed.authRevision!.seq).toBeGreaterThan(failStart.authRevision!.seq);

      const apiKeySaved = await manager.saveApiKey("agy", { apiKey: "sk-test-rev" }, "sess:1");
      expect(apiKeySaved.authRevision!.seq).toBeGreaterThan(failed.authRevision!.seq);

      const loggedOut = await manager.logout("agy", {}, "sess:1");
      expect(loggedOut.authFlow).toBeNull();
      expect(loggedOut.authRevision!.seq).toBeGreaterThan(apiKeySaved.authRevision!.seq);

      mode = "browser_hang";
      const expStart = await secondManager.startAuth("agy", { methodId: "browser" }, "sess:1");
      await waitForCondition(async () => {
        const cur = (await secondManager.getStatus({ ownerKey: "sess:1" })).providers.find((p) => p.vendor === "agy")!;
        return cur.authFlow?.phase === "expired";
      }, 3_000);
      const expired = (await secondManager.getStatus({ ownerKey: "sess:1" })).providers.find((p) => p.vendor === "agy")!;
      expect(expired.authRevision!.seq).toBeGreaterThan(expStart.authRevision!.seq);
      const expiredCleanup = await secondManager.cancelAuth("agy", { flowId: expStart.authFlow!.flowId, onlyIfWaiting: true }, "sess:1");
      expect(expiredCleanup.authFlow?.phase).toBe("expired");
      expect(expiredCleanup.authRevision).toEqual(expired.authRevision);

      mode = "superseded";
      const staleStart = manager.startAuth("agy", { methodId: "browser" }, "sess:1");
      await inspectEnteredPromise;
      mode = "browser_hang";
      const flow1 = await manager.startAuth("agy", { methodId: "browser" }, "sess:1");
      releaseInspect();
      await expect(staleStart).rejects.toThrow(/replaced/);
      holdNextInspect = true;
      inspectEnteredPromise = new Promise<void>((r) => {
        inspectEntered = r;
      });
      releaseInspectPromise = new Promise<void>((r) => {
        releaseInspect = r;
      });
      const cancelPromise = manager.cancelAuth("agy", { flowId: flow1.authFlow!.flowId }, "sess:1");
      await inspectEnteredPromise;

      const flow2 = await manager.startAuth("agy", { methodId: "browser" }, "sess:1");
      expect(flow2.authFlow?.flowId).not.toBe(flow1.authFlow?.flowId);
      expect(flow2.authRevision!.seq).toBeGreaterThan(flow1.authRevision!.seq);

      releaseInspect();
      const cancelResult = await cancelPromise;
      expect(cancelResult.authFlow?.flowId).toBe(flow2.authFlow!.flowId);
      expect(cancelResult.authFlow?.phase).toBe("waiting_browser");
      expect(cancelResult.authRevision).toEqual(flow2.authRevision);
    } finally {
      await manager.close();
      await secondManager.close();
      await models.close();
      rmSync(tempHome, { recursive: true, force: true });
    }
  });

  it("persists authRevision.epoch atomically and stays strictly monotonic across restarts, backwards clock skew, and corrupt state files", async () => {
    const tempHome = makeTempDir("hub-pm-epoch-persist-");
    const env: NodeJS.ProcessEnv = {
      ...isolatedVendorPaths(tempHome),
      HOME: tempHome,
      USERPROFILE: tempHome,
      PATH: "",
    };
    const paths = resolveHubPaths(env, tempHome, { home: join(tempHome, "hub") });
    const secrets = createManagedProviderSecrets(paths.providerSecretsFile);
    const runtime = createVendorRuntimeResolver({ paths, userHome: tempHome, baseEnv: env, platform: "linux", secrets });
    const models = createModelCatalogs({ sources: {} });

    const pm1 = createProviderManager({ runtime, models, now: () => 1_000 });
    const pm2 = createProviderManager({ runtime, models, now: () => 1_000 });
    try {
      const r1 = (await pm1.getStatus({ ownerKey: "sess:1" })).providers[0]!.authRevision!;
      const r2 = (await pm2.getStatus({ ownerKey: "sess:1" })).providers[0]!.authRevision!;
      expect(r2.epoch).toBeGreaterThan(r1.epoch);
      expect(existsSync(paths.providerAuthEpochFile)).toBe(true);
      const persisted = JSON.parse(readFileSync(paths.providerAuthEpochFile, "utf8")) as { version: number; epoch: number };
      expect(persisted).toEqual({ version: 1, epoch: r2.epoch });

      const futurePersistedEpoch = r2.epoch + 60_000;
      writeFileSync(paths.providerAuthEpochFile, JSON.stringify({ version: 1, epoch: futurePersistedEpoch }), "utf8");
      const pmAfterSkew = createProviderManager({ runtime, models, now: () => 500 });
      try {
        const r3 = (await pmAfterSkew.getStatus({ ownerKey: "sess:1" })).providers[0]!.authRevision!;
        expect(r3.epoch).toBe(futurePersistedEpoch + 1);
        const persistedAfterSkew = JSON.parse(readFileSync(paths.providerAuthEpochFile, "utf8")) as { epoch: number };
        expect(persistedAfterSkew.epoch).toBe(r3.epoch);

        writeFileSync(paths.providerAuthEpochFile, "{broken-json", "utf8");
        const pmAfterCorrupt = createProviderManager({ runtime, models, now: () => 100 });
        try {
          const r4 = (await pmAfterCorrupt.getStatus({ ownerKey: "sess:1" })).providers[0]!.authRevision!;
          expect(r4.epoch).toBeGreaterThan(r3.epoch);

          const foreignHome = process.platform === "win32" ? "/Users/nonexistent-foreign" : "C:\\Users\\nonexistent-foreign";
          const foreignPaths = resolveHubPaths(env, foreignHome, { platform: process.platform === "win32" ? "linux" : "win32" });
          const foreignRuntime = createVendorRuntimeResolver({
            paths: foreignPaths,
            userHome: foreignHome,
            baseEnv: env,
            platform: process.platform === "win32" ? "linux" : "win32",
            secrets,
          });
          const pmForeign = createProviderManager({ runtime: foreignRuntime, models, now: () => 100 });
          try {
            const r5 = (await pmForeign.getStatus({ ownerKey: "sess:1" })).providers[0]!.authRevision!;
            expect(r5.epoch).toBeGreaterThan(r4.epoch);
            expect(existsSync(join(process.cwd(), foreignPaths.providerAuthEpochFile))).toBe(false);
          } finally {
            await pmForeign.close();
          }
        } finally {
          await pmAfterCorrupt.close();
        }
      } finally {
        await pmAfterSkew.close();
      }
    } finally {
      await pm1.close();
      await pm2.close();
      await models.close();
      rmSync(tempHome, { recursive: true, force: true });
    }
  });
});
