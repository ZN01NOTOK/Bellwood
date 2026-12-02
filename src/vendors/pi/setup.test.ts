import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { writeExecutableNodeScript } from "../../../test/fake-cli-shim.ts";
import type { ManagedProviderSecrets, VendorSetupContext } from "../daemon-types.ts";
import { PI_BUILTIN_SUB_PROVIDERS, piSetupAdapter } from "./setup.ts";

let dir: string;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-setup-test-")));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function emptySecrets(): ManagedProviderSecrets {
  return {
    keys: () => [],
    has: () => false,
    getEnv: () => ({}),
    set: () => {},
    remove: () => {},
    fingerprint: () => "0",
  };
}

function makeCtx(overrides: Partial<VendorSetupContext> = {}): VendorSetupContext {
  return {
    platform: process.platform,
    userHome: dir,
    availability: "signed_out",
    executablePath: () => join(dir, "pi"),
    installed: () => true,
    env: () => ({ HOME: dir, PATH: process.env.PATH }),
    secrets: emptySecrets(),
    ...overrides,
  };
}

describe("piSetupAdapter", () => {
  it("marks google as API-key-only (supportsOauth: false) and excludes it from OAuth method targetIds", async () => {
    const google = PI_BUILTIN_SUB_PROVIDERS.find((p) => p.id === "google");
    expect(google?.supportsOauth).toBe(false);

    const inspected = await piSetupAdapter.inspectAuth(makeCtx());
    const apiKeyMethod = inspected.methods.find((m) => m.kind === "api_key");
    const browserMethod = inspected.methods.find((m) => m.kind === "browser_oauth");
    const deviceMethod = inspected.methods.find((m) => m.kind === "device_code");

    const googleTarget = apiKeyMethod?.kind === "api_key"
      ? apiKeyMethod.targets?.find((t) => t.id === "google")
      : undefined;
    expect(googleTarget?.supportsOauth).toBeUndefined();
    expect(browserMethod?.kind === "browser_oauth" ? browserMethod.targetIds : []).not.toContain("google");
    expect(deviceMethod?.kind === "device_code" ? deviceMethod.targetIds : []).not.toContain("google");
    expect(browserMethod?.kind === "browser_oauth" ? browserMethod.targetIds : []).toEqual(
      expect.arrayContaining(["anthropic", "openai-codex", "openrouter", "github-copilot", "xai"]),
    );
  });

  it("emits onDeviceCode when remote browser login uses --no-browser and prints a device code", async () => {
    const fakePi = writeExecutableNodeScript(
      join(dir, "pi"),
      `#!/usr/bin/env node
if (process.argv.includes("--no-browser")) {
  process.stdout.write("Open https://auth.openai.com/codex/device and enter code: EXI1-C76YA\\nWaiting...\\n");
  setTimeout(() => process.exit(0), 50);
} else {
  process.exit(1);
}
`,
    );

    const devices: Array<{ verificationUrl: string; userCode: string }> = [];
    await piSetupAdapter.startAuthFlow!(
      makeCtx({ executablePath: () => fakePi }),
      { methodId: "browser", targetId: "openai-codex", remoteHint: true },
      {
        onAuthorizeUrl: () => {},
        onDeviceCode: (payload) => devices.push(payload),
        onUserInput: () => {},
      },
      AbortSignal.timeout(5_000),
    );
    expect(devices).toEqual([{ verificationUrl: "https://auth.openai.com/codex/device", userCode: "EXI1-C76YA" }]);
  });
});
