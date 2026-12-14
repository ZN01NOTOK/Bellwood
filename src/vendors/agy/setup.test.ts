import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readJsonLog } from "../../../test/append-log.ts";
import { writeExecutableNodeScript } from "../../../test/fake-cli-shim.ts";
import { removeTreeWithRetry } from "../../daemon/platform/index.ts";
import type { ManagedProviderSecrets, VendorSetupContext } from "../daemon-types.ts";
import { agySetupAdapter } from "./setup.ts";

function makeSecrets(): { secrets: ManagedProviderSecrets; store: Record<string, string> } {
  const store: Record<string, string> = {};
  const secrets: ManagedProviderSecrets = {
    keys: () => Object.keys(store),
    has: (_vendor, name) => name in store,
    getEnv: () => ({ ...store }),
    set: (_vendor, entries) => {
      Object.assign(store, entries);
    },
    remove: (_vendor, keys) => {
      if (!keys) {
        for (const k of Object.keys(store)) delete store[k];
        return;
      }
      for (const k of keys) delete store[k];
    },
    fingerprint: () => JSON.stringify(store),
  };
  return { secrets, store };
}

function writeFile(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, { mode: 0o600 });
}

describe("agySetupAdapter", () => {
  let dir: string;

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "agy-setup-test-")));
  });

  afterEach(async () => {
    await removeTreeWithRetry(dir);
  });

  function makeCtx(overrides: Partial<VendorSetupContext> = {}): {
    ctx: VendorSetupContext;
    store: Record<string, string>;
  } {
    const { secrets, store } = makeSecrets();
    const ctx: VendorSetupContext = {
      platform: process.platform,
      userHome: dir,
      availability: "signed_out",
      executablePath: () => join(dir, "agy"),
      installed: () => true,
      env: () => ({ HOME: dir, USERPROFILE: dir, PATH: process.env.PATH }),
      secrets,
      ...overrides,
    };
    return { ctx, store };
  }

  it("sends ACP method 'logout' (not 'auth/logout') and cleans all OAuth token and cache files", async () => {
    const rpcLogFile = join(dir, "rpc.jsonl");
    const fakeAgy = writeExecutableNodeScript(
      join(dir, "agy"),
      `#!/usr/bin/env node
const fs = require("node:fs");
const readline = require("node:readline");
const out = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  fs.appendFileSync(${JSON.stringify(rpcLogFile)}, JSON.stringify(msg) + "\\n");
  if (msg.method === "initialize") {
    out({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
  } else if (msg.method === "logout") {
    out({ jsonrpc: "2.0", id: msg.id, result: {} });
  } else {
    out({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found: " + msg.method } });
  }
});
`,
    );

    const tokenFiles = [
      join(dir, ".gemini", "antigravity-cli", "antigravity-oauth-token"),
      join(dir, ".gemini", "antigravity-cli", "cache", "acp-auth-state.json"),
      join(dir, ".gemini", "jetski-standalone-oauth-token"),
      join(dir, ".gemini", "oauth_creds.json"),
    ];
    for (const file of tokenFiles) writeFile(file, '{"token":"secret"}');
    const settingsFile = join(dir, ".gemini", "antigravity-cli", "settings.json");
    writeFile(settingsFile, '{\n  "modelProvider": "gemini",\n  "theme": "light"\n}\n');

    const { ctx, store } = makeCtx({ executablePath: () => fakeAgy });
    ctx.secrets.set("agy", { GEMINI_API_KEY: "AIzaSyTest" });

    await agySetupAdapter.signOut(ctx);

    const rpcs = readJsonLog<{ method: string }>(rpcLogFile);
    expect(rpcs.map((r) => r.method)).toEqual(["initialize", "logout"]);
    expect(store).toEqual({});
    expect(readFileSync(settingsFile, "utf8")).not.toContain('"modelProvider"');
    for (const file of tokenFiles) {
      expect(existsSync(file), file).toBe(false);
    }
  });

  it("propagates ACP logout RPC failures instead of silently swallowing them, while still clearing local files", async () => {
    const fakeAgy = writeExecutableNodeScript(
      join(dir, "agy"),
      `#!/usr/bin/env node
const readline = require("node:readline");
const out = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    out({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
  } else {
    out({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "keychain locked" } });
  }
});
`,
    );

    const tokenFile = join(dir, ".gemini", "antigravity-cli", "antigravity-oauth-token");
    writeFile(tokenFile, "token");
    const { ctx } = makeCtx({ executablePath: () => fakeAgy });

    await expect(agySetupAdapter.signOut(ctx)).rejects.toThrow(/keychain locked/i);
    expect(existsSync(tokenFile)).toBe(false);
  });

  it("treats already-signed-out ACP logout errors as success when no local credentials remain", async () => {
    const fakeAgy = writeExecutableNodeScript(
      join(dir, "agy"),
      `#!/usr/bin/env node
const readline = require("node:readline");
const out = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    out({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
  } else {
    out({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "Not logged in" } });
  }
});
`,
    );

    const { ctx } = makeCtx({ executablePath: () => fakeAgy });
    await expect(agySetupAdapter.signOut(ctx)).resolves.toBeUndefined();
  });

  it("inspectAuth recognizes headless Linux OAuth token files and ignores cache-only acp-auth-state.json", async () => {
    const { ctx } = makeCtx({ availability: "unknown" });

    expect(await agySetupAdapter.inspectAuth(ctx)).toMatchObject({
      accountSummary: null,
      canSignOut: false,
    });

    // Cache file alone must not report Signed in.
    writeFile(join(dir, ".gemini", "antigravity-cli", "cache", "acp-auth-state.json"), '{"loggedIn":false}');
    expect(await agySetupAdapter.inspectAuth(ctx)).toMatchObject({
      accountSummary: null,
      canSignOut: false,
    });

    // Headless Linux antigravity-oauth-token must be recognized.
    const oauthToken = join(dir, ".gemini", "antigravity-cli", "antigravity-oauth-token");
    writeFile(oauthToken, "opaque-token");
    expect(await agySetupAdapter.inspectAuth(ctx)).toMatchObject({
      accountSummary: "Signed in",
      canSignOut: true,
    });

    // Jetski standalone token must also be recognized and cleaned up on signOut.
    await agySetupAdapter.signOut({ ...ctx, installed: () => false });
    expect(await agySetupAdapter.inspectAuth(ctx)).toMatchObject({
      accountSummary: null,
      canSignOut: false,
    });

    const jetskiToken = join(dir, ".gemini", "jetski-standalone-oauth-token");
    writeFile(jetskiToken, '{"email":"tokyo@example.com"}');
    expect(await agySetupAdapter.inspectAuth(ctx)).toMatchObject({
      accountSummary: "tokyo@example.com",
      canSignOut: true,
    });

    await agySetupAdapter.signOut({ ...ctx, installed: () => false });
    expect(existsSync(jetskiToken)).toBe(false);
    expect(existsSync(join(dir, ".gemini", "antigravity-cli", "cache", "acp-auth-state.json"))).toBe(false);
  });

  it("uses agy acp --login directly for remote or headless Linux oauth-personal and completes via pasted landing URL", async () => {
    const argvLogFile = join(dir, "argv.jsonl");
    const fakeAgy = writeExecutableNodeScript(
      join(dir, "agy"),
      `#!/usr/bin/env node
const fs = require("node:fs");
const readline = require("node:readline");
fs.appendFileSync(${JSON.stringify(argvLogFile)}, JSON.stringify(process.argv.slice(2)) + "\\n");
if (process.argv[2] === "acp" && process.argv[3] === "--login") {
  process.stdout.write("Open this link in a browser to log in with Google:\\n\\n  https://accounts.google.com/o/oauth2/auth?redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=st_headless\\n\\nThen paste the authorization code, or the full URL of the page you land on, and press Enter:\\n");
  readline.createInterface({ input: process.stdin }).once("line", (line) => {
    if (line.trim() === "https://antigravity.google/oauth-callback?state=st_headless&code=ok_code") {
      process.exit(0);
    }
    process.stderr.write("bad code\\n");
    process.exit(1);
  });
} else {
  process.stderr.write("unexpected invocation: " + process.argv.slice(2).join(" ") + "\\n");
  process.exit(1);
}
`,
    );

    const settingsFile = join(dir, ".gemini", "antigravity-cli", "settings.json");
    writeFile(settingsFile, '{\n  "modelProvider": "gemini"\n}\n');

    for (const scenario of [
      { platform: "darwin", remoteHint: true, env: { HOME: dir, PATH: process.env.PATH } },
      { platform: "linux", remoteHint: false, env: { HOME: dir, PATH: process.env.PATH } },
    ]) {
      const { ctx, store } = makeCtx({
        platform: scenario.platform,
        executablePath: () => fakeAgy,
        env: () => scenario.env,
      });
      ctx.secrets.set("agy", { GEMINI_API_KEY: "AIzaOldKey" });

      let authUrl: string | null = null;
      let sendInput: ((input: string) => void | Promise<void>) | null = null;
      const flowPromise = agySetupAdapter.startAuthFlow!(
        ctx,
        { methodId: "browser", variantId: "oauth-personal", remoteHint: scenario.remoteHint },
        {
          onAuthorizeUrl: (url) => {
            authUrl = url;
            void sendInput?.("https://antigravity.google/oauth-callback?state=st_headless&code=ok_code");
          },
          onDeviceCode: () => {},
          onUserInput: (handler) => {
            sendInput = handler;
          },
        },
        AbortSignal.timeout(5_000),
      );
      await flowPromise;
      expect(authUrl).toBe(
        "https://accounts.google.com/o/oauth2/auth?redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=st_headless",
      );
      expect(store).toEqual({});
      expect(readFileSync(settingsFile, "utf8")).not.toContain('"modelProvider"');
    }

    const invocations = readJsonLog<string[]>(argvLogFile);
    expect(invocations).toEqual([
      ["acp", "--login"],
      ["acp", "--login"],
    ]);
  });

  it.each([
    { name: "missing list", authMethods: undefined },
    { name: "empty list", authMethods: [] },
    { name: "malformed list", authMethods: [{ id: "oauth-personal" }, { id: " " }] },
    { name: "enterprise advertised", authMethods: [{ id: "oauth-personal" }, { id: "oauth-business" }] },
  ])("keeps enterprise ACP and prepares the headless environment ($name)", async ({ authMethods }) => {
    const envLogFile = join(dir, "env.json");
    const fakeAgy = writeExecutableNodeScript(
      join(dir, "agy"),
      `#!/usr/bin/env node
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const readline = require("node:readline");
const out = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    out({ jsonrpc: "2.0", id: msg.id, result: ${JSON.stringify({ protocolVersion: 1, authMethods })} });
  } else if (msg.method === "authenticate") {
    fs.writeFileSync(${JSON.stringify(envLogFile)}, JSON.stringify({
      methodId: msg.params.methodId,
      SSH_CONNECTION: process.env.SSH_CONNECTION ?? null,
      SSH_CLIENT: process.env.SSH_CLIENT ?? null,
      SSH_TTY: process.env.SSH_TTY ?? null,
      DISPLAY: process.env.DISPLAY ?? null,
      hasBrowser: Boolean(process.env.BROWSER),
    }));
    if (process.env.BROWSER) {
      spawnSync(process.env.BROWSER, ["https://accounts.google.com/o/oauth2/auth?redirect_uri=http%3A%2F%2Flocalhost%3A50123%2Fauth%2Fcallback&state=st_biz"], { stdio: "ignore" });
    }
    out({ jsonrpc: "2.0", id: msg.id, result: {} });
  }
});
`,
    );

    const { ctx } = makeCtx({
      platform: "linux",
      executablePath: () => fakeAgy,
      env: () => ({
        HOME: dir,
        PATH: process.env.PATH,
        SSH_CONNECTION: "1.2.3.4 1111 5.6.7.8 22",
        SSH_CLIENT: "1.2.3.4 1111 22",
        SSH_TTY: "/dev/pts/0",
      }),
    });

    let capturedUrl: string | null = null;
    await agySetupAdapter.startAuthFlow!(
      ctx,
      { methodId: "browser", variantId: "oauth-business", remoteHint: true, loopbackBridge: true },
      {
        onAuthorizeUrl: (url) => {
          capturedUrl = url;
        },
        onDeviceCode: () => {},
        onUserInput: () => {},
      },
      AbortSignal.timeout(5_000),
    );

    const seenEnv = JSON.parse(readFileSync(envLogFile, "utf8")) as Record<string, unknown>;
    expect(seenEnv).toEqual({
      methodId: "oauth-business",
      SSH_CONNECTION: null,
      SSH_CLIENT: null,
      SSH_TTY: null,
      DISPLAY: ":0",
      hasBrowser: true,
    });
    expect(capturedUrl).toBe(
      "https://accounts.google.com/o/oauth2/auth?redirect_uri=http%3A%2F%2Flocalhost%3A50123%2Fauth%2Fcallback&state=st_biz",
    );
  });

  it("delivers the local Mac login URL once even when agy also prints it", async () => {
    const log = join(dir, "argv.jsonl");
    const url = "https://accounts.google.com/o/oauth2/auth?state=test";
    const fakeAgy = writeExecutableNodeScript(join(dir, "agy"), `
require("node:fs").appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + "\\n");
if (process.argv[2] === "--version") console.log("1.5.30");
else if (process.argv[2] === "login") {
  const run = require("node:child_process").execFileSync;
  if (process.platform === "win32") run(process.execPath, [process.env.FUSA_CAPTURE_SCRIPT, "${url}"]);
  else run("open", ["${url}"]);
  console.log("${url}");
} else process.exit(1);
`);
    const { ctx, store } = makeCtx({
      platform: "darwin",
      executablePath: () => fakeAgy,
      env: () => ({ HOME: dir, PATH: dir }),
    });
    ctx.secrets.set("agy", { GEMINI_API_KEY: "old-key" });
    const urls: string[] = [];
    await agySetupAdapter.startAuthFlow!(ctx, { methodId: "browser" }, {
      onAuthorizeUrl: (value) => urls.push(value),
      onDeviceCode: () => {},
      onUserInput: () => { throw new Error("Unexpected paste prompt"); },
    }, AbortSignal.timeout(5_000));
    expect(readJsonLog<string[]>(log)).toEqual([["--version"], ["login"]]);
    expect(urls).toEqual([url]);
    expect(store).toEqual({});
  });

  it("falls back automatically from agy acp authenticate to agy acp --login when oauth-personal reports No browser", async () => {
    const argvLogFile = join(dir, "fallback-argv.jsonl");
    const fakeAgy = writeExecutableNodeScript(
      join(dir, "agy"),
      `#!/usr/bin/env node
const fs = require("node:fs");
const readline = require("node:readline");
const out = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
fs.appendFileSync(${JSON.stringify(argvLogFile)}, JSON.stringify(process.argv.slice(2)) + "\\n");

if (process.argv[2] === "acp" && process.argv[3] === "--login") {
  process.stdout.write("Open this link:\\n  https://accounts.google.com/o/oauth2/auth?redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=st_fb\\n");
  readline.createInterface({ input: process.stdin }).once("line", (line) => {
    process.exit(line.trim() === "fb-code-123" ? 0 : 1);
  });
} else {
  readline.createInterface({ input: process.stdin }).on("line", (line) => {
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      out({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
    } else if (msg.method === "authenticate") {
      out({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32603, message: "No browser is available here. Run agy acp --login." },
      });
    }
  });
}
`,
    );

    const { ctx } = makeCtx({
      platform: "darwin",
      env: () => ({ HOME: dir, PATH: process.env.PATH, SSH_TTY: "/dev/ttys001" }),
      executablePath: () => fakeAgy,
    });

    let authUrl: string | null = null;
    let sendInput: ((input: string) => void | Promise<void>) | null = null;
    await agySetupAdapter.startAuthFlow!(
      ctx,
      { methodId: "browser", variantId: "oauth-personal", remoteHint: false },
      {
        onAuthorizeUrl: (url) => {
          authUrl = url;
          void sendInput?.("fb-code-123");
        },
        onDeviceCode: () => {},
        onUserInput: (handler) => {
          sendInput = handler;
        },
      },
      AbortSignal.timeout(5_000),
    );

    expect(readJsonLog<string[]>(argvLogFile)).toEqual([
      ["acp"],
      ["acp", "--login"],
    ]);
    expect(authUrl).toBe(
      "https://accounts.google.com/o/oauth2/auth?redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=st_fb",
    );
  });

  it.each([
    { name: "local desktop", remoteHint: false, loopbackBridge: false, display: ":1", paste: null },
    { name: "remote headless", remoteHint: true, loopbackBridge: true, display: "", paste: "ok_code" },
    { name: "remote desktop", remoteHint: undefined, loopbackBridge: true, display: ":1", paste: "bad_code" },
  ])("keeps personal onboarding on the CLI host ($name)", async ({ remoteHint, loopbackBridge, display, paste }) => {
    const argvLogFile = join(dir, "agy-bridge-argv.jsonl");
    const onboarding = "http://127.0.0.1:46879/onboarding?login=true&acpOnboarding=1";
    const google = "https://accounts.google.com/o/oauth2/auth?redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=st_bridge";
    const fakeAgy = writeExecutableNodeScript(
      join(dir, "agy"),
      `#!/usr/bin/env node
const fs = require("node:fs");
const readline = require("node:readline");
const { spawnSync } = require("node:child_process");
const out = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
fs.appendFileSync(${JSON.stringify(argvLogFile)}, JSON.stringify(process.argv.slice(2)) + "\\n");
const input = readline.createInterface({ input: process.stdin });
if (process.argv[3] === "--login") {
  process.stdout.write("Open this link in a browser to log in with Google:\\n  ${google}\\n");
  input.once("line", (line) => process.exit(line === "ok_code" ? 0 : 1));
} else input.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    out({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
  } else if (msg.method === "authenticate") {
    if (process.env.BROWSER) {
      spawnSync(process.env.BROWSER, ["${onboarding}"], { stdio: "ignore" });
    }
    out({ jsonrpc: "2.0", id: msg.id, result: { authenticated: true } });
  }
});
`,
    );

    const { ctx, store } = makeCtx({
      platform: loopbackBridge ? "darwin" : "linux",
      env: () => ({ HOME: dir, PATH: process.env.PATH, DISPLAY: display }),
      executablePath: () => fakeAgy,
    });
    ctx.secrets.set("agy", { GEMINI_API_KEY: "old-key" });
    const settings = join(dir, ".gemini", "antigravity-cli", "settings.json");
    writeFile(settings, '{"modelProvider":"gemini"}');

    const urls: string[] = [];
    let sendInput: ((input: string) => void | Promise<void>) | undefined;
    const flow = agySetupAdapter.startAuthFlow!(
      ctx,
      { methodId: "browser", variantId: "oauth-personal", remoteHint, loopbackBridge },
      {
        onAuthorizeUrl: (url) => {
          urls.push(url);
          if (paste) void sendInput?.(paste);
        },
        onDeviceCode: () => {},
        onUserInput: (handler) => {
          sendInput = handler;
        },
      },
      AbortSignal.timeout(15_000),
    );

    if (paste === "bad_code") {
      await expect(flow).rejects.toThrow(/Sign-in failed/);
      expect(store).toEqual({ GEMINI_API_KEY: "old-key" });
      expect(readFileSync(settings, "utf8")).toBe('{"modelProvider":"gemini"}');
    } else {
      await flow;
      expect(store).toEqual({});
    }
    expect(urls).toEqual([paste ? google : onboarding]);
    expect(readJsonLog<string[]>(argvLogFile)).toEqual([paste ? ["acp", "--login"] : ["acp"]]);
  });
});
