import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { writeExecutableNodeScript } from "../../../test/fake-cli-shim.ts";
import {
  AGENT_VENDORS,
  API_PATHS,
  PEER_PROXY_HEADERS_TIMEOUT_MS,
  PROVIDER_LOGOUT_TIMEOUT_MS,
  vendorSpec,
  type AgentVendor,
} from "../../shared/index.ts";
import { resolveHubPaths } from "../../shared/paths.ts";
import { VENDOR_DAEMONS } from "../../vendors/daemon-registry.ts";
import type { VendorSetupContext } from "../../vendors/daemon-types.ts";
import { createModelCatalogs } from "../driver/model-catalog.ts";
import { removeTreeWithRetry } from "../platform/index.ts";
import { openTestDb } from "../store/test-helpers.ts";
import { FakeLedger } from "../ui-server/fake-ledger.ts";
import { createUiServer } from "../ui-server/server.ts";
import { testLogin } from "../ui-server/test-login.ts";
import {
  createManagedProviderSecrets,
  createProviderManager,
  createVendorRuntimeResolver,
} from "./index.ts";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

function makeTempDir(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

function writeFile(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, { mode: 0o600 });
}

function isolatedVendorPaths(home: string, ...allowed: AgentVendor[]): NodeJS.ProcessEnv {
  return Object.fromEntries(
    AGENT_VENDORS.filter((vendor) => !allowed.includes(vendor)).map((vendor) => [
      vendorSpec(vendor).cli.envVar,
      join(home, "missing", vendor),
    ]),
  );
}

type SignOutKind = "acp_cli" | "subcommand_cli" | "pi_targets" | "file_only" | "secrets_only";

const VENDOR_SIGNOUT_KIND: Record<AgentVendor, SignOutKind> = {
  agy: "acp_cli",
  claude: "subcommand_cli",
  codex: "subcommand_cli",
  cursor: "subcommand_cli",
  pi: "pi_targets",
  deepseek: "file_only",
  kimi: "file_only",
  opencode: "secrets_only",
};

describe("all-vendor signOut contract", () => {
  let root: string;

  beforeEach(() => {
    root = makeTempDir("bellwood-signout-contract-");
  });

  afterEach(async () => {
    await removeTreeWithRetry(root);
  });

  it("gives PROVIDER_LOGOUT_TIMEOUT_MS enough headroom for cold CLI startup while staying under PEER_PROXY_HEADERS_TIMEOUT_MS", () => {
    expect(PROVIDER_LOGOUT_TIMEOUT_MS).toBeGreaterThanOrEqual(20_000);
    expect(PROVIDER_LOGOUT_TIMEOUT_MS).toBeLessThan(PEER_PROXY_HEADERS_TIMEOUT_MS);
  });

  it.each(AGENT_VENDORS)("%s: setup.ts never silently swallows signOut failures with .catch(() => ...)", (vendor) => {
    const setupSource = readFileSync(join(REPO_ROOT, "src", "vendors", vendor, "setup.ts"), "utf8");
    const signOutStart = setupSource.indexOf("async signOut(");
    expect(signOutStart, `${vendor}/setup.ts must implement signOut`).toBeGreaterThanOrEqual(0);
    const signOutSlice = setupSource.slice(signOutStart);
    expect(signOutSlice).not.toMatch(/\.catch\(\s*\(\s*\)\s*=>\s*(?:undefined|null|\{\s*\})\s*\)/u);
  });

  it.each(AGENT_VENDORS)(
    "%s: ProviderManager.logout surfaces adapter failure over HTTP instead of returning 200",
    async (vendor) => {
      const home = join(root, `fail-${vendor}`);
      mkdirSync(home, { recursive: true });
      const fakeBin = writeExecutableNodeScript(join(home, vendor), "#!/usr/bin/env node\nprocess.exit(0);\n");
      const baseEnv: NodeJS.ProcessEnv = {
        ...isolatedVendorPaths(home),
        [vendorSpec(vendor).cli.envVar]: fakeBin,
        HOME: home,
        USERPROFILE: home,
      };
      const paths = resolveHubPaths(baseEnv, home, { home: join(home, "hub") });
      const secrets = createManagedProviderSecrets(paths.providerSecretsFile);
      const runtime = createVendorRuntimeResolver({ paths, userHome: home, baseEnv, secrets });
      const models = createModelCatalogs({ sources: {} });
      const manager = createProviderManager({
        runtime,
        models,
        adapters: {
          [vendor]: {
            ...VENDOR_DAEMONS[vendor].setup!,
            async signOut() {
              throw new Error(`${vendorSpec(vendor).label} sign-out failed: keychain locked with sk-secret1234567890abcd`);
            },
          },
        },
      });
      const db = openTestDb();
      const port = 4395;
      const host = `127.0.0.1:${port}`;
      const app = createUiServer({
        ledger: new FakeLedger().asLedger(),
        token: "secret-ui-token-0123456789abcdef",
        db,
        port,
        uploadsDir: paths.uploadsDir,
        sentFilesDir: paths.sentFilesDir,
        staticDir: join(home, "no-static"),
        models,
        providers: manager,
      });

      try {
        const client = testLogin(db, port);
        const res = await app.inject({
          method: "POST",
          url: API_PATHS.providerAuthLogout(vendor),
          headers: { host, origin: `http://${host}`, cookie: client.cookie() },
          payload: {},
        });
        expect(res.statusCode).toBe(500);
        const body = res.json<{ code: string; error: string }>();
        expect(body.error).toContain("sign-out failed");
        expect(body.error).toContain("keychain locked");
        expect(body.error).not.toContain("sk-secret1234567890abcd");
      } finally {
        await manager.close();
        await models.close();
        await app.close();
        db.close();
      }
    },
  );

  it.each(AGENT_VENDORS)(
    "%s: ProviderManager.logout rejects when the provider still reports canSignOut after signOut returns",
    async (vendor) => {
      const home = join(root, `still-signed-in-${vendor}`);
      mkdirSync(home, { recursive: true });
      const fakeBin = writeExecutableNodeScript(join(home, vendor), "#!/usr/bin/env node\nprocess.exit(0);\n");
      const baseEnv: NodeJS.ProcessEnv = {
        ...isolatedVendorPaths(home),
        [vendorSpec(vendor).cli.envVar]: fakeBin,
        HOME: home,
        USERPROFILE: home,
      };
      const paths = resolveHubPaths(baseEnv, home, { home: join(home, "hub") });
      const secrets = createManagedProviderSecrets(paths.providerSecretsFile);
      const runtime = createVendorRuntimeResolver({ paths, userHome: home, baseEnv, secrets });
      const models = createModelCatalogs({ sources: {} });
      const baseAdapter = VENDOR_DAEMONS[vendor].setup!;
      const manager = createProviderManager({
        runtime,
        models,
        adapters: {
          [vendor]: {
            ...baseAdapter,
            async inspectAuth(ctx: VendorSetupContext) {
              const res = await baseAdapter.inspectAuth(ctx);
              return { ...res, accountSummary: "Still signed in", canSignOut: true };
            },
            async signOut() {},
          },
        },
      });

      try {
        await expect(manager.logout(vendor, {}, "session:1")).rejects.toThrow(/still signed in/i);
      } finally {
        await manager.close();
        await models.close();
      }
    },
  );

  it.each(AGENT_VENDORS)(
    "%s: adapter signOut enforces real error propagation and clean already-signed-out handling",
    async (vendor) => {
      const kind = VENDOR_SIGNOUT_KIND[vendor];
      const home = join(root, `adapter-${vendor}`);
      mkdirSync(home, { recursive: true });
      const secrets = createManagedProviderSecrets(join(home, "provider-secrets.json"));
      const adapter = VENDOR_DAEMONS[vendor].setup!;

      if (kind === "acp_cli" || kind === "subcommand_cli") {
        const failingScript =
          kind === "acp_cli"
            ? `#!/usr/bin/env node
const readline = require("node:readline");
const out = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") out({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
  else out({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } });
});
`
            : `#!/usr/bin/env node
process.stderr.write("keychain access denied\\n");
process.exit(1);
`;
        const alreadyOutScript =
          kind === "acp_cli"
            ? `#!/usr/bin/env node
const readline = require("node:readline");
const out = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") out({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
  else out({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "Not logged in" } });
});
`
            : `#!/usr/bin/env node
process.stderr.write("Not logged in\\n");
process.exit(1);
`;
        const failBin = writeExecutableNodeScript(join(home, `${vendor}-fail`), failingScript);
        const alreadyOutBin = writeExecutableNodeScript(join(home, `${vendor}-out`), alreadyOutScript);

        await expect(
          adapter.signOut({
            platform: process.platform,
            userHome: home,
            availability: "available",
            executablePath: () => failBin,
            installed: () => true,
            env: () => ({ HOME: home, USERPROFILE: home, PATH: process.env.PATH }),
            secrets,
          }),
        ).rejects.toThrow(/sign-out failed/i);

        await expect(
          adapter.signOut({
            platform: process.platform,
            userHome: home,
            availability: "signed_out",
            executablePath: () => alreadyOutBin,
            installed: () => true,
            env: () => ({ HOME: home, USERPROFILE: home, PATH: process.env.PATH }),
            secrets,
          }),
        ).resolves.toBeUndefined();
        return;
      }

      if (kind === "pi_targets") {
        const authPath = join(home, ".pi", "agent", "auth.json");
        writeFile(authPath, JSON.stringify({ "custom-prov": { type: "api_key", key: "sk-1" }, openai: { type: "api_key", key: "sk-2" } }));
        const failBin = writeExecutableNodeScript(
          join(home, "pi-fail"),
          '#!/usr/bin/env node\nprocess.stderr.write("storage I/O failure\\n");\nprocess.exit(1);\n',
        );
        const unknownBin = writeExecutableNodeScript(
          join(home, "pi-unknown"),
          '#!/usr/bin/env node\nprocess.stderr.write("Unknown provider \\"custom-prov\\"\\n");\nprocess.exit(1);\n',
        );

        await expect(
          adapter.signOut(
            {
              platform: process.platform,
              userHome: home,
              availability: "available",
              executablePath: () => failBin,
              installed: () => true,
              env: () => ({ HOME: home, USERPROFILE: home, PATH: process.env.PATH }),
              secrets,
            },
            { targetId: "openai" },
          ),
        ).rejects.toThrow(/storage I\/O failure/i);

        await expect(
          adapter.signOut(
            {
              platform: process.platform,
              userHome: home,
              availability: "available",
              executablePath: () => unknownBin,
              installed: () => true,
              env: () => ({ HOME: home, USERPROFILE: home, PATH: process.env.PATH }),
              secrets,
            },
            { targetId: "custom-prov" },
          ),
        ).resolves.toBeUndefined();
        const remaining = JSON.parse(readFileSync(authPath, "utf8")) as Record<string, unknown>;
        expect(remaining["custom-prov"]).toBeUndefined();
        return;
      }

      if (kind === "file_only") {
        // Empty home sign-out succeeds cleanly for file-based vendors.
        await expect(
          adapter.signOut({
            platform: process.platform,
            userHome: home,
            availability: "signed_out",
            executablePath: () => `/nonexistent/${vendor}`,
            installed: () => false,
            env: () => ({ HOME: home, USERPROFILE: home }),
            secrets,
          }),
        ).resolves.toBeUndefined();
        return;
      }

      // secrets_only (e.g. opencode): managed secrets are cleared cleanly.
      secrets.set(vendor, { OPENCODE_API_KEY: "sk-test" });
      await adapter.signOut({
        platform: process.platform,
        userHome: home,
        availability: "available",
        executablePath: () => `/nonexistent/${vendor}`,
        installed: () => false,
        env: () => ({ HOME: home, USERPROFILE: home }),
        secrets,
      });
      expect(secrets.keys(vendor)).toEqual([]);
    },
  );

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "kimi and deepseek propagate unreadable credential filesystem errors instead of swallowing them",
    async () => {
      const secrets = createManagedProviderSecrets(join(root, "provider-secrets.json"));

      const kimiHome = join(root, "kimi-eacces");
      const credsDir = join(kimiHome, ".kimi-code", "credentials");
      mkdirSync(credsDir, { recursive: true });
      writeFile(join(credsDir, "kimi-code.json"), "{}");
      chmodSync(credsDir, 0o000);
      try {
        await expect(
          VENDOR_DAEMONS.kimi.setup!.signOut({
            platform: process.platform,
            userHome: kimiHome,
            availability: "available",
            executablePath: () => "/nonexistent/kimi",
            installed: () => false,
            env: () => ({ HOME: kimiHome }),
            secrets,
          }),
        ).rejects.toThrow(/sign-out failed|EACCES|permission/i);
      } finally {
        chmodSync(credsDir, 0o700);
      }

      const dshHome = join(root, "deepseek-eacces");
      const credYaml = join(dshHome, ".dsh", ".credentials.yaml");
      writeFile(credYaml, "version: 1\nrefs:\n  DEEPSEEK_API_KEY: \"sk-1\"\n");
      chmodSync(credYaml, 0o000);
      try {
        await expect(
          VENDOR_DAEMONS.deepseek.setup!.signOut({
            platform: process.platform,
            userHome: dshHome,
            availability: "available",
            executablePath: () => "/nonexistent/dsh",
            installed: () => false,
            env: () => ({ HOME: dshHome }),
            secrets,
          }),
        ).rejects.toThrow(/sign-out failed/i);
      } finally {
        chmodSync(credYaml, 0o600);
      }
      expect(existsSync(credYaml)).toBe(true);
    },
  );
});
