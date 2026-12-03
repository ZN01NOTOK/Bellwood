import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { writeExecutableNodeScript } from "../../../test/fake-cli-shim.ts";
import type { VendorAvailability } from "../../shared/index.ts";
import type { ManagedProviderSecrets, VendorSetupContext } from "../daemon-types.ts";
import { extractDeviceCodeFromOutput } from "../_common/setup/browser-capture.ts";
import { claudeSetupAdapter } from "./setup.ts";

let dir: string;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "claude-setup-test-")));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function memorySecrets(initial: Record<string, string> = {}): ManagedProviderSecrets {
  const map = new Map(Object.entries(initial));
  return {
    keys: () => [...map.keys()],
    has: (_vendor, envName) => {
      const val = map.get(envName);
      return typeof val === "string" && val.trim() !== "";
    },
    getEnv: () => Object.fromEntries(map),
    set: (_vendor, entries) => {
      for (const [k, v] of Object.entries(entries)) map.set(k, v);
    },
    remove: (_vendor, names) => {
      if (!names) map.clear();
      else for (const name of names) map.delete(name);
    },
    fingerprint: () => String(map.size),
  };
}

function makeCtx(options: {
  availability: VendorAvailability;
  secrets?: Record<string, string>;
  env?: Record<string, string | undefined>;
}): VendorSetupContext {
  return {
    platform: process.platform,
    userHome: dir,
    availability: options.availability,
    executablePath: () => "/usr/local/bin/claude",
    installed: () => options.availability !== "not_installed",
    env: () => ({ HOME: dir, ...options.env }),
    secrets: memorySecrets(options.secrets),
  };
}

describe("claudeSetupAdapter.inspectAuth", () => {
  it("ignores leftover .claude.json oauthAccount and stale .credentials.json when availability is signed_out", async () => {
    writeFileSync(
      join(dir, ".claude.json"),
      JSON.stringify({ oauthAccount: { emailAddress: "failed-login@example.com" } }),
    );
    mkdirSync(join(dir, ".claude"), { recursive: true });
    writeFileSync(join(dir, ".claude", ".credentials.json"), JSON.stringify({ stale: true }));

    const inspected = await claudeSetupAdapter.inspectAuth(makeCtx({ availability: "signed_out" }));
    expect(inspected.accountSummary).toBeNull();
    expect(inspected.canSignOut).toBe(false);
  });

  it("does not trust .claude.json oauthAccount alone when availability is unknown and .credentials.json is absent", async () => {
    writeFileSync(
      join(dir, ".claude.json"),
      JSON.stringify({ oauthAccount: { emailAddress: "stale@example.com" } }),
    );

    const inspected = await claudeSetupAdapter.inspectAuth(makeCtx({ availability: "unknown" }));
    expect(inspected.accountSummary).toBeNull();
    expect(inspected.canSignOut).toBe(false);
  });

  it("returns email summary and canSignOut when availability is available", async () => {
    writeFileSync(
      join(dir, ".claude.json"),
      JSON.stringify({ oauthAccount: { emailAddress: "dev@example.com" } }),
    );

    const withEmail = await claudeSetupAdapter.inspectAuth(makeCtx({ availability: "available" }));
    expect(withEmail.accountSummary).toBe("dev@example.com");
    expect(withEmail.canSignOut).toBe(true);

    rmSync(join(dir, ".claude.json"));
    const withoutEmail = await claudeSetupAdapter.inspectAuth(makeCtx({ availability: "available" }));
    expect(withoutEmail.accountSummary).toBe("Signed in");
    expect(withoutEmail.canSignOut).toBe(true);
  });

  it("reports configured managed API key or OAuth token regardless of catalog availability", async () => {
    const apiKey = await claudeSetupAdapter.inspectAuth(
      makeCtx({ availability: "signed_out", secrets: { ANTHROPIC_API_KEY: "sk-ant-test" } }),
    );
    expect(apiKey.accountSummary).toBe("API key configured");
    expect(apiKey.canSignOut).toBe(true);

    const oauthToken = await claudeSetupAdapter.inspectAuth(
      makeCtx({ availability: "signed_out", secrets: { CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat-test" } }),
    );
    expect(oauthToken.accountSummary).toBe("Token configured");
    expect(oauthToken.canSignOut).toBe(true);
  });
});

describe("claudeSetupAdapter.startAuthFlow", () => {
  it("ignores $BROWSER localhost URL in remoteHint mode and reliably emits the stdout hosted short URL", async () => {
    const fakeClaude = writeExecutableNodeScript(
      join(dir, "claude"),
      `#!/usr/bin/env node
const { spawnSync } = require("node:child_process");
const readline = require("node:readline");
const loopbackUrl = "https://claude.com/cai/oauth/authorize?code=true&redirect_uri=http%3A%2F%2Flocalhost%3A65111%2Fcallback&state=st_local";
if (process.env.BROWSER) {
  spawnSync(process.env.BROWSER, [loopbackUrl], { stdio: "ignore" });
}
setTimeout(() => {
  process.stdout.write("Opening browser to sign in…\\nIf the browser didn't open, visit:\\nhttps://claude.ai/oauth/authorize?z-hostedShortToken\\nPaste code here if prompted > ");
}, 60);
readline.createInterface({ input: process.stdin }).once("line", (line) => {
  process.exit(line.trim() === "code#state" ? 0 : 1);
});
`,
    );

    const baseCtx = makeCtx({ availability: "signed_out", env: { PATH: process.env.PATH } });
    const ctx: VendorSetupContext = { ...baseCtx, executablePath: () => fakeClaude };

    const remoteUrls: string[] = [];
    let sendInput: ((input: string) => void | Promise<void>) | null = null;
    await claudeSetupAdapter.startAuthFlow!(
      ctx,
      { methodId: "browser", variantId: "claudeai", remoteHint: true },
      {
        onAuthorizeUrl: (url) => {
          remoteUrls.push(url);
          void sendInput?.("code#state");
        },
        onDeviceCode: () => {},
        onUserInput: (handler) => {
          sendInput = handler;
        },
      },
      AbortSignal.timeout(15_000),
    );
    expect(remoteUrls).toEqual(["https://claude.ai/oauth/authorize?z-hostedShortToken"]);

    const localUrls: string[] = [];
    sendInput = null;
    await claudeSetupAdapter.startAuthFlow!(
      ctx,
      { methodId: "browser", variantId: "claudeai", remoteHint: false },
      {
        onAuthorizeUrl: (url) => {
          localUrls.push(url);
          void sendInput?.("code#state");
        },
        onDeviceCode: () => {},
        onUserInput: (handler) => {
          sendInput = handler;
        },
      },
      AbortSignal.timeout(15_000),
    );
    expect(localUrls).toEqual([
      "https://claude.com/cai/oauth/authorize?code=true&redirect_uri=http%3A%2F%2Flocalhost%3A65111%2Fcallback&state=st_local",
    ]);
  });

  it("captures $BROWSER localhost URL in remoteHint mode when loopbackBridge is true", async () => {
    const fakeClaude = writeExecutableNodeScript(
      join(dir, "claude-bridged"),
      `#!/usr/bin/env node
const { spawnSync } = require("node:child_process");
const readline = require("node:readline");
const loopbackUrl = "https://claude.com/cai/oauth/authorize?code=true&redirect_uri=http%3A%2F%2Flocalhost%3A65111%2Fcallback&state=st_local";
if (process.env.BROWSER) {
  spawnSync(process.env.BROWSER, [loopbackUrl], { stdio: "ignore" });
}
setTimeout(() => {
  process.stdout.write("Opening browser to sign in…\\nhttps://claude.ai/oauth/authorize?z-hostedShortToken\\n");
}, 60);
readline.createInterface({ input: process.stdin }).once("line", (line) => {
  process.exit(line.trim() === "code#state" ? 0 : 1);
});
`,
    );

    const baseCtx = makeCtx({ availability: "signed_out", env: { PATH: process.env.PATH } });
    const ctx: VendorSetupContext = { ...baseCtx, executablePath: () => fakeClaude };

    const bridgedUrls: string[] = [];
    let sendInput: ((input: string) => void | Promise<void>) | null = null;
    await claudeSetupAdapter.startAuthFlow!(
      ctx,
      { methodId: "browser", variantId: "claudeai", remoteHint: true, loopbackBridge: true },
      {
        onAuthorizeUrl: (url) => {
          bridgedUrls.push(url);
          void sendInput?.("code#state");
        },
        onDeviceCode: () => {},
        onUserInput: (handler) => {
          sendInput = handler;
        },
      },
      AbortSignal.timeout(15_000),
    );
    expect(bridgedUrls).toEqual([
      "https://claude.com/cai/oauth/authorize?code=true&redirect_uri=http%3A%2F%2Flocalhost%3A65111%2Fcallback&state=st_local",
    ]);
  });

  it("does not misclassify PKCE or state substrings inside OAuth URLs as device codes", () => {
    expect(
      extractDeviceCodeFromOutput(
        "Open this link:\n  https://accounts.google.com/o/oauth2/auth?code_challenge=abc-K7M2-P4R9Q&state=ABCD-EFGH1\nPaste code:\n",
      ),
    ).toBeNull();
    expect(
      extractDeviceCodeFromOutput(
        "Open https://auth.openai.com/codex/device and enter code: EXI1-C76YA\nWaiting...\n",
      ),
    ).toEqual({
      verificationUrl: "https://auth.openai.com/codex/device",
      userCode: "EXI1-C76YA",
    });
  });
});
