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
});
