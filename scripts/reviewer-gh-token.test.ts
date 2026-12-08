import { execFile } from "node:child_process";
import { createPrivateKey, createPublicKey, generateKeyPairSync, verify, type KeyObject } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { beforeAll, describe, expect, it } from "vitest";
import {
  DEFAULT_GITHUB_API_URL,
  DEFAULT_HTTP_TIMEOUT_MS,
  GITHUB_API_VERSION,
  JWT_CLOCK_SKEW_SECONDS,
  JWT_EXPIRES_IN_SECONDS,
  MAX_RESPONSE_BYTES,
  createGitHubAppJwt,
  exchangeInstallationToken,
  main,
  parseReviewerTokenConfig,
  redactSecrets,
  type ReviewerTokenConfig,
  type ReviewerTokenDeps,
} from "./reviewer-gh-token.ts";

const execFileAsync = promisify(execFile);
const SCRIPT_PATH = resolve(import.meta.dirname, "reviewer-gh-token.ts");
const FIXED_NOW_SECONDS = 1_765_160_000;

let rsaPkcs1Pem = "";
let rsaPkcs8Pem = "";
let rsaPublicPem = "";
let rsaPublicKey!: KeyObject;
let rsaPrivateKey!: KeyObject;
let otherRsaPublicKey!: KeyObject;
let ed25519Pkcs8Pem = "";

function wrapBase64(text: string, width = 64): string {
  const b64 = Buffer.from(text, "utf8").toString("base64");
  const lines: string[] = [];
  for (let i = 0; i < b64.length; i += width) {
    lines.push(b64.slice(i, i + width));
  }
  return `\n  ${lines.join("\r\n  ")}  \n`;
}

function pemBodyLines(pem: string): string[] {
  return pem
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length >= 12 && !line.startsWith("-----"));
}

function assertNoSecretLeak(output: string, pem: string, b64: string, extraTokens: readonly string[] = []): void {
  expect(output).not.toContain("-----BEGIN");
  expect(output).not.toContain("-----END");
  const compactB64 = b64.replace(/\s+/gu, "");
  if (compactB64.length >= 16) {
    expect(output).not.toContain(compactB64);
    expect(output).not.toContain(compactB64.slice(0, 24));
  }
  for (const line of pemBodyLines(pem)) {
    expect(output).not.toContain(line);
  }
  expect(output).not.toMatch(/\beyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+/u);
  expect(output).not.toMatch(/\b(?:gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,})/u);
  for (const token of extraTokens) {
    expect(output).not.toContain(token);
  }
}

function makeMemoryIo(overrides: Partial<ReviewerTokenDeps> = {}): {
  deps: ReviewerTokenDeps;
  stdout: () => string;
  stderr: () => string;
} {
  let out = "";
  let err = "";
  const deps: ReviewerTokenDeps = {
    fetch: overrides.fetch ?? (async () => new Response("{}", { status: 500 })),
    nowSeconds: overrides.nowSeconds ?? (() => FIXED_NOW_SECONDS),
    timeoutMs: overrides.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS,
    writeOut: (text) => {
      out += text;
    },
    writeErr: (text) => {
      err += text;
    },
  };
  return { deps, stdout: () => out, stderr: () => err };
}

function buildSubprocessEnv(overrides: Readonly<Record<string, string>>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase();
    if (
      upper.startsWith("GH_REVIEWER_") ||
      upper === "HTTP_PROXY" ||
      upper === "HTTPS_PROXY" ||
      upper === "ALL_PROXY"
    ) {
      delete env[key];
    }
  }
  return { ...env, NO_PROXY: "127.0.0.1,localhost", ...overrides };
}

async function withLocalHttpServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = createServer(handler);
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => resolveListen());
  });
  const { port } = server.address() as AddressInfo;
  try {
    await run(`http://127.0.0.1:${port}`);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  }
}

beforeAll(() => {
  const pair = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs1", format: "pem" },
  });
  rsaPkcs1Pem = pair.privateKey;
  rsaPublicPem = pair.publicKey;
  rsaPrivateKey = createPrivateKey({ key: rsaPkcs1Pem, format: "pem" });
  rsaPkcs8Pem = rsaPrivateKey.export({ type: "pkcs8", format: "pem" }).toString();
  rsaPublicKey = createPublicKey({ key: rsaPublicPem, format: "pem" });
  otherRsaPublicKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey;

  const edPair = generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  ed25519Pkcs8Pem = edPair.privateKey;
});

describe("createGitHubAppJwt", () => {
  it("signs an RS256 JWT with backdated iat, bounded exp, and verifiable RSA-SHA256 signature", () => {
    const jwt = createGitHubAppJwt({
      appId: "123456",
      privateKey: rsaPrivateKey,
      nowSeconds: FIXED_NOW_SECONDS,
    });

    const parts = jwt.split(".");
    expect(parts).toHaveLength(3);
    const [encodedHeader, encodedPayload, encodedSig] = parts as [string, string, string];

    const header = JSON.parse(Buffer.from(encodedHeader, "base64url").toString("utf8")) as Record<string, unknown>;
    expect(header).toEqual({ alg: "RS256", typ: "JWT" });

    const payload = JSON.parse(Buffer.from(encodedPayload, "base64url").toString("utf8")) as Record<string, unknown>;
    expect(payload).toEqual({
      iat: FIXED_NOW_SECONDS - JWT_CLOCK_SKEW_SECONDS,
      exp: FIXED_NOW_SECONDS + JWT_EXPIRES_IN_SECONDS,
      iss: "123456",
    });
    expect((payload.exp as number) - (payload.iat as number)).toBe(600);

    const signingInput = Buffer.from(`${encodedHeader}.${encodedPayload}`, "ascii");
    const sigBytes = Buffer.from(encodedSig, "base64url");
    expect(verify("RSA-SHA256", signingInput, rsaPublicKey, sigBytes)).toBe(true);
    expect(verify("RSA-SHA256", signingInput, otherRsaPublicKey, sigBytes)).toBe(false);
    expect(verify("RSA-SHA256", Buffer.from(`${encodedHeader}.tampered`, "ascii"), rsaPublicKey, sigBytes)).toBe(false);
  });

  it("rejects non-integer appId or invalid timestamps", () => {
    expect(() => createGitHubAppJwt({ appId: "bad", privateKey: rsaPrivateKey, nowSeconds: FIXED_NOW_SECONDS })).toThrow(
      /appId/u,
    );
    expect(() => createGitHubAppJwt({ appId: "123", privateKey: rsaPrivateKey, nowSeconds: 30 })).toThrow(/nowSeconds/u);
  });
});

describe("parseReviewerTokenConfig", () => {
  it("accepts PKCS#1 and PKCS#8 RSA PEM keys with multi-line CRLF base64 wrapping and normalizes API URLs", () => {
    const wrappedPkcs1 = wrapBase64(rsaPkcs1Pem, 64);
    const res1 = parseReviewerTokenConfig({
      GH_REVIEWER_APP_ID: "42",
      GH_REVIEWER_INSTALLATION_ID: "987654321",
      GH_REVIEWER_PRIVATE_KEY_B64: wrappedPkcs1,
    });
    expect(res1.ok).toBe(true);
    if (res1.ok) {
      expect(res1.config.appId).toBe("42");
      expect(res1.config.installationId).toBe("987654321");
      expect(res1.config.apiBaseUrl).toBe(DEFAULT_GITHUB_API_URL);
      expect(res1.config.privateKey.asymmetricKeyType).toBe("rsa");
    }

    const wrappedPkcs8 = wrapBase64(rsaPkcs8Pem, 76).replace(/=+(\s*)$/u, "$1");
    const res2 = parseReviewerTokenConfig({
      GH_REVIEWER_APP_ID: "100",
      GH_REVIEWER_INSTALLATION_ID: "200",
      GH_REVIEWER_PRIVATE_KEY_B64: wrappedPkcs8,
      GH_REVIEWER_API_URL: "https://ghe.example.test/api/v3///",
    });
    expect(res2.ok).toBe(true);
    if (res2.ok) {
      expect(res2.config.apiBaseUrl).toBe("https://ghe.example.test/api/v3");
    }
  });

  it("rejects missing, malformed, or wrong-type inputs without echoing secrets", async () => {
    const validKeyB64 = wrapBase64(rsaPkcs1Pem);
    const misplacedToken = "ghp_MisplacedSecretTokenValue1234567890";
    const corruptPem = rsaPkcs1Pem.replace(/[A-Za-z0-9]/gu, "A");

    const invalidEnvs: Array<Record<string, string | undefined>> = [
      {},
      { GH_REVIEWER_APP_ID: "   ", GH_REVIEWER_INSTALLATION_ID: "", GH_REVIEWER_PRIVATE_KEY_B64: "  \n " },
      { GH_REVIEWER_APP_ID: "0", GH_REVIEWER_INSTALLATION_ID: "123", GH_REVIEWER_PRIVATE_KEY_B64: validKeyB64 },
      { GH_REVIEWER_APP_ID: "-7", GH_REVIEWER_INSTALLATION_ID: "123", GH_REVIEWER_PRIVATE_KEY_B64: validKeyB64 },
      { GH_REVIEWER_APP_ID: "012", GH_REVIEWER_INSTALLATION_ID: "123", GH_REVIEWER_PRIVATE_KEY_B64: validKeyB64 },
      { GH_REVIEWER_APP_ID: "12.3", GH_REVIEWER_INSTALLATION_ID: "123", GH_REVIEWER_PRIVATE_KEY_B64: validKeyB64 },
      { GH_REVIEWER_APP_ID: misplacedToken, GH_REVIEWER_INSTALLATION_ID: "123", GH_REVIEWER_PRIVATE_KEY_B64: validKeyB64 },
      { GH_REVIEWER_APP_ID: "123", GH_REVIEWER_INSTALLATION_ID: misplacedToken, GH_REVIEWER_PRIVATE_KEY_B64: validKeyB64 },
      { GH_REVIEWER_APP_ID: "123", GH_REVIEWER_INSTALLATION_ID: "456", GH_REVIEWER_PRIVATE_KEY_B64: "not-valid-base64!!!" },
      { GH_REVIEWER_APP_ID: "123", GH_REVIEWER_INSTALLATION_ID: "456", GH_REVIEWER_PRIVATE_KEY_B64: rsaPkcs1Pem },
      {
        GH_REVIEWER_APP_ID: "123",
        GH_REVIEWER_INSTALLATION_ID: "456",
        GH_REVIEWER_PRIVATE_KEY_B64: Buffer.from("plain text secret", "utf8").toString("base64"),
      },
      {
        GH_REVIEWER_APP_ID: "123",
        GH_REVIEWER_INSTALLATION_ID: "456",
        GH_REVIEWER_PRIVATE_KEY_B64: Buffer.from(corruptPem, "utf8").toString("base64"),
      },
      {
        GH_REVIEWER_APP_ID: "123",
        GH_REVIEWER_INSTALLATION_ID: "456",
        GH_REVIEWER_PRIVATE_KEY_B64: Buffer.from(`extra-header\n${rsaPkcs1Pem}`, "utf8").toString("base64"),
      },
      {
        GH_REVIEWER_APP_ID: "123",
        GH_REVIEWER_INSTALLATION_ID: "456",
        GH_REVIEWER_PRIVATE_KEY_B64: Buffer.from(rsaPublicPem, "utf8").toString("base64"),
      },
      {
        GH_REVIEWER_APP_ID: "123",
        GH_REVIEWER_INSTALLATION_ID: "456",
        GH_REVIEWER_PRIVATE_KEY_B64: Buffer.from(ed25519Pkcs8Pem, "utf8").toString("base64"),
      },
      {
        GH_REVIEWER_APP_ID: "123",
        GH_REVIEWER_INSTALLATION_ID: "456",
        GH_REVIEWER_PRIVATE_KEY_B64: validKeyB64,
        GH_REVIEWER_API_URL: `https://user:${misplacedToken}@api.github.com`,
      },
      {
        GH_REVIEWER_APP_ID: "123",
        GH_REVIEWER_INSTALLATION_ID: "456",
        GH_REVIEWER_PRIVATE_KEY_B64: validKeyB64,
        GH_REVIEWER_API_URL: "ftp://api.github.com",
      },
      {
        GH_REVIEWER_APP_ID: "123",
        GH_REVIEWER_INSTALLATION_ID: "456",
        GH_REVIEWER_PRIVATE_KEY_B64: validKeyB64,
        GH_REVIEWER_API_URL: `https://api.github.com?token=${misplacedToken}`,
      },
    ];

    for (const env of invalidEnvs) {
      const { deps, stdout, stderr } = makeMemoryIo();
      const code = await main([], env, deps);
      expect(code).toBe(1);
      expect(stdout()).toBe("");
      expect(stderr()).toContain("reviewer-gh-token:");
      assertNoSecretLeak(stderr(), rsaPkcs1Pem, validKeyB64, [misplacedToken, "plain text secret"]);
      assertNoSecretLeak(stderr(), ed25519Pkcs8Pem, Buffer.from(ed25519Pkcs8Pem).toString("base64"));
    }

    const argRun = makeMemoryIo();
    expect(await main([misplacedToken], {
      GH_REVIEWER_APP_ID: "123",
      GH_REVIEWER_INSTALLATION_ID: "456",
      GH_REVIEWER_PRIVATE_KEY_B64: validKeyB64,
    }, argRun.deps)).toBe(1);
    expect(argRun.stdout()).toBe("");
    assertNoSecretLeak(argRun.stderr(), rsaPkcs1Pem, validKeyB64, [misplacedToken]);
  });
});

describe("exchangeInstallationToken and redactSecrets", () => {
  it("redacts PEM keys, base64 fragments, JWTs, Bearer headers, and GitHub tokens across non-2xx and network failures", async () => {
    const keyB64 = wrapBase64(rsaPkcs1Pem);
    const leakedInstallToken = "ghs_LeakedServerToken1234567890abcdef";
    const leakedPat = "github_pat_11ABCDEF0123456789_secretTokenPayload987654321";

    expect(
      redactSecrets(`err Bearer eyJhbGciOiJSUzI1NiJ9.eyJpc3MiOiIxIn0.c2ln and ${leakedInstallToken} and ${leakedPat}`),
    ).toBe("err Bearer [redacted] and [redacted] and [redacted]");

    const non2xxIo = makeMemoryIo({
      fetch: async (_input, init) => {
        const auth = (init?.headers as Record<string, string> | undefined)?.Authorization ?? "";
        return new Response(
          JSON.stringify({
            message: `Bad credentials for ${auth} key=${keyB64} pem=${rsaPkcs1Pem} tok=${leakedInstallToken} pat=${leakedPat}`,
          }),
          { status: 401, headers: { "Content-Type": "application/json" } },
        );
      },
    });
    const code401 = await main(
      [],
      {
        GH_REVIEWER_APP_ID: "12345",
        GH_REVIEWER_INSTALLATION_ID: "67890",
        GH_REVIEWER_PRIVATE_KEY_B64: keyB64,
      },
      non2xxIo.deps,
    );
    expect(code401).toBe(1);
    expect(non2xxIo.stdout()).toBe("");
    expect(non2xxIo.stderr()).toContain("HTTP 401");
    assertNoSecretLeak(non2xxIo.stderr(), rsaPkcs1Pem, keyB64, [leakedInstallToken, leakedPat]);

    const html502Io = makeMemoryIo({
      fetch: async (_input, init) => {
        const auth = (init?.headers as Record<string, string> | undefined)?.Authorization ?? "";
        return new Response(`<html>502 Gateway dump ${auth} ${leakedInstallToken}</html>`, { status: 502 });
      },
    });
    expect(
      await main(
        [],
        {
          GH_REVIEWER_APP_ID: "12345",
          GH_REVIEWER_INSTALLATION_ID: "67890",
          GH_REVIEWER_PRIVATE_KEY_B64: keyB64,
        },
        html502Io.deps,
      ),
    ).toBe(1);
    expect(html502Io.stdout()).toBe("");
    expect(html502Io.stderr()).toContain("HTTP 502");
    assertNoSecretLeak(html502Io.stderr(), rsaPkcs1Pem, keyB64, [leakedInstallToken]);

    const thrownIo = makeMemoryIo({
      fetch: async (_input, init) => {
        const auth = (init?.headers as Record<string, string> | undefined)?.Authorization ?? "";
        throw new Error(`socket hang up while sending ${auth} with ${leakedInstallToken}`);
      },
    });
    expect(
      await main(
        [],
        {
          GH_REVIEWER_APP_ID: "12345",
          GH_REVIEWER_INSTALLATION_ID: "67890",
          GH_REVIEWER_PRIVATE_KEY_B64: keyB64,
        },
        thrownIo.deps,
      ),
    ).toBe(1);
    expect(thrownIo.stdout()).toBe("");
    expect(thrownIo.stderr()).toContain("request failed");
    assertNoSecretLeak(thrownIo.stderr(), rsaPkcs1Pem, keyB64, [leakedInstallToken]);
  });

  it("rejects malformed 2xx payloads, whitespace-injected tokens, and oversized responses", async () => {
    const cfg: ReviewerTokenConfig = {
      appId: "123",
      installationId: "456",
      privateKey: rsaPrivateKey,
      apiBaseUrl: DEFAULT_GITHUB_API_URL,
    };

    for (const body of [
      "not-json",
      JSON.stringify({}),
      JSON.stringify({ token: "" }),
      JSON.stringify({ token: "ghs_bad\ninjected" }),
      "x".repeat(MAX_RESPONSE_BYTES + 1024),
    ]) {
      const res = await exchangeInstallationToken(cfg, {
        fetch: async () => new Response(body, { status: 201 }),
        nowSeconds: () => FIXED_NOW_SECONDS,
      });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error).not.toContain("ghs_bad");
      }
    }
  });
});

describe("subprocess CLI execution against local node:http fake GitHub API", () => {
  it("exchanges a verified RS256 JWT for an installation token and prints only the bare token on stdout", async () => {
    const expectedToken = "ghs_SubprocessVerifiedInstallationToken0123456789";
    let capturedMethod = "";
    let capturedUrl = "";
    let capturedAccept = "";
    let capturedVersion = "";
    let capturedAuth = "";

    await withLocalHttpServer(
      (req, res) => {
        capturedMethod = req.method ?? "";
        capturedUrl = req.url ?? "";
        capturedAccept = String(req.headers.accept ?? "");
        capturedVersion = String(req.headers["x-github-api-version"] ?? "");
        capturedAuth = String(req.headers.authorization ?? "");

        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            token: expectedToken,
            expires_at: "2026-12-08T11:21:07Z",
            permissions: { pull_requests: "write", issues: "write" },
          }),
        );
      },
      async (baseUrl) => {
        const { stdout, stderr } = await execFileAsync(process.execPath, [SCRIPT_PATH], {
          env: buildSubprocessEnv({
            GH_REVIEWER_APP_ID: "314159",
            GH_REVIEWER_INSTALLATION_ID: "27182818",
            GH_REVIEWER_PRIVATE_KEY_B64: wrapBase64(rsaPkcs1Pem, 64),
            GH_REVIEWER_API_URL: `${baseUrl}/`,
          }),
          encoding: "utf8",
        });

        expect(stderr).toBe("");
        expect(stdout).toBe(`${expectedToken}\n`);
        expect(stdout.trim()).toBe(expectedToken);
      },
    );

    expect(capturedMethod).toBe("POST");
    expect(capturedUrl).toBe("/app/installations/27182818/access_tokens");
    expect(capturedAccept).toBe("application/vnd.github+json");
    expect(capturedVersion).toBe(GITHUB_API_VERSION);
    expect(capturedAuth.startsWith("Bearer ")).toBe(true);

    const jwt = capturedAuth.slice("Bearer ".length);
    const [h, p, s] = jwt.split(".") as [string, string, string];
    const claims = JSON.parse(Buffer.from(p, "base64url").toString("utf8")) as {
      iss: string;
      iat: number;
      exp: number;
    };
    expect(claims.iss).toBe("314159");
    expect(claims.exp - claims.iat).toBe(600);
    expect(verify("RSA-SHA256", Buffer.from(`${h}.${p}`, "ascii"), rsaPublicKey, Buffer.from(s, "base64url"))).toBe(
      true,
    );
  });

  it("exits non-zero with empty stdout and redacted stderr when the local fake GitHub API returns non-2xx", async () => {
    const keyB64 = wrapBase64(rsaPkcs1Pem, 72);
    const echoedSecretToken = "ghs_EchoedUpstreamSecretToken987654321";

    await withLocalHttpServer(
      (req, res) => {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            message: `Installation suspended (${String(req.headers.authorization ?? "")}, ${echoedSecretToken})`,
          }),
        );
      },
      async (baseUrl) => {
        const outcome = await execFileAsync(process.execPath, [SCRIPT_PATH], {
          env: buildSubprocessEnv({
            GH_REVIEWER_APP_ID: "314159",
            GH_REVIEWER_INSTALLATION_ID: "27182818",
            GH_REVIEWER_PRIVATE_KEY_B64: keyB64,
            GH_REVIEWER_API_URL: baseUrl,
          }),
          encoding: "utf8",
        }).then(
          () => ({ exitedZero: true as const, code: 0, stdout: "", stderr: "" }),
          (err: NodeJS.ErrnoException & { stdout?: string; stderr?: string; code?: number }) => ({
            exitedZero: false as const,
            code: err.code,
            stdout: err.stdout ?? "",
            stderr: err.stderr ?? "",
          }),
        );

        expect(outcome.exitedZero).toBe(false);
        expect(outcome.code).toBe(1);
        expect(outcome.stdout).toBe("");
        expect(outcome.stderr).toContain("HTTP 403");
        expect(outcome.stderr).toContain("Installation suspended");
        assertNoSecretLeak(outcome.stderr, rsaPkcs1Pem, keyB64, [echoedSecretToken]);
      },
    );
  });

  it("refuses to follow HTTP 3xx redirects so the Bearer JWT is never forwarded", async () => {
    let redirectedTargetReached = false;
    await withLocalHttpServer(
      (req, res) => {
        if (req.url === "/redirected") {
          redirectedTargetReached = true;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ token: "ghs_ShouldNeverFollowRedirect012345" }));
          return;
        }
        res.writeHead(307, { Location: "/redirected" });
        res.end();
      },
      async (baseUrl) => {
        const outcome = await execFileAsync(process.execPath, [SCRIPT_PATH], {
          env: buildSubprocessEnv({
            GH_REVIEWER_APP_ID: "314159",
            GH_REVIEWER_INSTALLATION_ID: "27182818",
            GH_REVIEWER_PRIVATE_KEY_B64: wrapBase64(rsaPkcs1Pem),
            GH_REVIEWER_API_URL: baseUrl,
          }),
          encoding: "utf8",
        }).then(
          () => ({ code: 0, stdout: "", stderr: "" }),
          (err: NodeJS.ErrnoException & { stdout?: string; stderr?: string; code?: number }) => ({
            code: err.code,
            stdout: err.stdout ?? "",
            stderr: err.stderr ?? "",
          }),
        );

        expect(outcome.code).toBe(1);
        expect(outcome.stdout).toBe("");
        expect(outcome.stderr).toContain("HTTP 307");
        expect(redirectedTargetReached).toBe(false);
      },
    );
  });
});
