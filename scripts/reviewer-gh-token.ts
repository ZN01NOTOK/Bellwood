import { createPrivateKey, sign, type KeyObject } from "node:crypto";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const DEFAULT_GITHUB_API_URL = "https://api.github.com";
export const GITHUB_API_VERSION = "2022-11-28";
export const JWT_CLOCK_SKEW_SECONDS = 60;
export const JWT_EXPIRES_IN_SECONDS = 540;
export const DEFAULT_HTTP_TIMEOUT_MS = 15_000;
export const MAX_RESPONSE_BYTES = 64 * 1024;

const MAX_ERROR_DETAIL_CHARS = 160;
const POSITIVE_INT = /^[1-9][0-9]{0,19}$/u;
const PADDED_BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u;
const UNPADDED_BASE64 = /^[A-Za-z0-9+/]+$/u;
const PEM_PRIVATE_KEY = /^\s*-----BEGIN (RSA )?PRIVATE KEY-----\r?\n[A-Za-z0-9+/=\r\n \t]+\r?\n-----END \1PRIVATE KEY-----\s*$/u;
const MIN_RSA_MODULUS_BITS = 2048;

const PEM_BLOCK_ANYWHERE = /-----BEGIN [^-]+-----[\s\S]*?-----END [^-]+-----/gu;
const PEM_HEADER_ANYWHERE = /-----BEGIN [^-]+-----/gu;
const JWT_ANYWHERE = /\beyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]*)?/gu;
const AUTH_SCHEME_ANYWHERE = /\b(Bearer|Basic)\s+\S+/giu;
const GITHUB_TOKEN_ANYWHERE = /\b(?:gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,}|v1\.[0-9a-f]{16,})\b/giu;
const OPAQUE_SECRET_RUN = /[A-Za-z0-9+/=_-]{32,}/gu;

export interface ReviewerTokenConfig {
  readonly appId: string;
  readonly installationId: string;
  readonly privateKey: KeyObject;
  readonly apiBaseUrl: string;
}

export interface ReviewerTokenDeps {
  readonly fetch: typeof fetch;
  readonly nowSeconds: () => number;
  readonly timeoutMs?: number;
  readonly writeOut: (text: string) => void;
  readonly writeErr: (text: string) => void;
}

function normalizeBase64(raw: string): string | null {
  const compact = raw.replace(/[ \t\r\n]+/gu, "");
  if (compact.length === 0 || compact.length % 4 === 1) return null;
  if (compact.includes("=")) {
    return compact.length % 4 === 0 && PADDED_BASE64.test(compact) ? compact : null;
  }
  if (!UNPADDED_BASE64.test(compact)) return null;
  const pad = (4 - (compact.length % 4)) % 4;
  return `${compact}${"=".repeat(pad)}`;
}

function collectSecretFragments(rawPrivateKeyB64: string | undefined): string[] {
  if (!rawPrivateKeyB64) return [];
  const fragments = new Set<string>();
  const trimmed = rawPrivateKeyB64.trim();
  if (trimmed.length >= 8) fragments.add(trimmed);
  const compact = rawPrivateKeyB64.replace(/[ \t\r\n]+/gu, "");
  if (compact.length >= 8) fragments.add(compact);
  for (const line of rawPrivateKeyB64.split(/\r?\n/u)) {
    const cleanLine = line.trim();
    if (cleanLine.length >= 8) fragments.add(cleanLine);
  }
  const normalized = normalizeBase64(rawPrivateKeyB64);
  if (normalized !== null) {
    const decoded = Buffer.from(normalized, "base64").toString("utf8");
    if (decoded.trim().length >= 8) fragments.add(decoded.trim());
    for (const line of decoded.split(/\r?\n/u)) {
      const cleanLine = line.trim();
      if (cleanLine.length >= 8 && !cleanLine.startsWith("-----")) fragments.add(cleanLine);
    }
  }
  return [...fragments];
}

export function redactSecrets(text: string, extraSecrets: readonly string[] = []): string {
  let out = text;
  const ordered = [...new Set(extraSecrets.filter((item) => item.length >= 8))].sort((a, b) => b.length - a.length);
  for (const secret of ordered) {
    if (out.includes(secret)) out = out.split(secret).join("[redacted]");
  }
  return out
    .replace(PEM_BLOCK_ANYWHERE, "[redacted]")
    .replace(PEM_HEADER_ANYWHERE, "[redacted]")
    .replace(JWT_ANYWHERE, "[redacted]")
    .replace(AUTH_SCHEME_ANYWHERE, "$1 [redacted]")
    .replace(GITHUB_TOKEN_ANYWHERE, "[redacted]");
}

function sanitizeUntrustedDetail(raw: string, extraSecrets: readonly string[]): string {
  const singleLine = redactSecrets(raw, extraSecrets)
    .replace(OPAQUE_SECRET_RUN, "[redacted]")
    .replace(/\s+/gu, " ")
    .trim();
  if (singleLine.length <= MAX_ERROR_DETAIL_CHARS) return singleLine;
  return `${singleLine.slice(0, MAX_ERROR_DETAIL_CHARS - 1)}...`;
}

function parseApiBaseUrl(rawUrl: string | undefined): { ok: true; url: string } | { ok: false; error: string } {
  if (rawUrl === undefined || rawUrl === "") return { ok: true, url: DEFAULT_GITHUB_API_URL };
  if (rawUrl.trim() !== rawUrl || rawUrl.length === 0) {
    return { ok: false, error: "GH_REVIEWER_API_URL must be a valid http or https URL without surrounding whitespace" };
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, error: "GH_REVIEWER_API_URL must be a valid http or https URL" };
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return { ok: false, error: "GH_REVIEWER_API_URL must use http or https" };
  }
  if (parsed.username !== "" || parsed.password !== "" || parsed.search !== "" || parsed.hash !== "") {
    return { ok: false, error: "GH_REVIEWER_API_URL must not include credentials, query parameters, or fragments" };
  }
  const normalized = `${parsed.origin}${parsed.pathname}`.replace(/\/+$/u, "");
  return { ok: true, url: normalized };
}

function parsePrivateKeyFromBase64(rawB64: string): { ok: true; key: KeyObject } | { ok: false; error: string } {
  const normalized = normalizeBase64(rawB64);
  if (normalized === null) {
    return { ok: false, error: "GH_REVIEWER_PRIVATE_KEY_B64 must be valid base64 encoding an RSA PEM private key" };
  }
  const pem = Buffer.from(normalized, "base64").toString("utf8");
  if (!PEM_PRIVATE_KEY.test(pem)) {
    return { ok: false, error: "GH_REVIEWER_PRIVATE_KEY_B64 must decode to an unencrypted RSA PEM private key" };
  }
  let key: KeyObject;
  try {
    key = createPrivateKey({ key: pem, format: "pem" });
  } catch {
    // Discard OpenSSL's raw message so malformed key material is never echoed.
    return { ok: false, error: "GH_REVIEWER_PRIVATE_KEY_B64 did not decode to a valid RSA PEM private key" };
  }
  if (key.type !== "private" || key.asymmetricKeyType !== "rsa") {
    return { ok: false, error: "GH_REVIEWER_PRIVATE_KEY_B64 must encode an RSA private key" };
  }
  const modulusLength = key.asymmetricKeyDetails?.modulusLength;
  if (modulusLength !== undefined && modulusLength < MIN_RSA_MODULUS_BITS) {
    return { ok: false, error: `GH_REVIEWER_PRIVATE_KEY_B64 RSA key must be at least ${MIN_RSA_MODULUS_BITS} bits` };
  }
  return { ok: true, key };
}

export function parseReviewerTokenConfig(
  env: Readonly<Record<string, string | undefined>>,
): { ok: true; config: ReviewerTokenConfig } | { ok: false; error: string } {
  const requiredNames = [
    "GH_REVIEWER_APP_ID",
    "GH_REVIEWER_INSTALLATION_ID",
    "GH_REVIEWER_PRIVATE_KEY_B64",
  ] as const;
  const missing = requiredNames.filter((name) => !env[name] || env[name]!.trim() === "");
  if (missing.length > 0) {
    return { ok: false, error: `missing required environment variable(s): ${missing.join(", ")}` };
  }

  const appId = env.GH_REVIEWER_APP_ID!;
  if (!POSITIVE_INT.test(appId)) {
    return { ok: false, error: "GH_REVIEWER_APP_ID must be a positive integer string" };
  }

  const installationId = env.GH_REVIEWER_INSTALLATION_ID!;
  if (!POSITIVE_INT.test(installationId)) {
    return { ok: false, error: "GH_REVIEWER_INSTALLATION_ID must be a positive integer string" };
  }

  const apiUrlResult = parseApiBaseUrl(env.GH_REVIEWER_API_URL);
  if (!apiUrlResult.ok) return apiUrlResult;

  const keyResult = parsePrivateKeyFromBase64(env.GH_REVIEWER_PRIVATE_KEY_B64!);
  if (!keyResult.ok) return keyResult;

  return {
    ok: true,
    config: {
      appId,
      installationId,
      privateKey: keyResult.key,
      apiBaseUrl: apiUrlResult.url,
    },
  };
}

export function createGitHubAppJwt(input: {
  readonly appId: string;
  readonly privateKey: KeyObject;
  readonly nowSeconds: number;
}): string {
  if (!POSITIVE_INT.test(input.appId)) {
    throw new Error("appId must be a positive integer string");
  }
  if (!Number.isInteger(input.nowSeconds) || input.nowSeconds <= JWT_CLOCK_SKEW_SECONDS) {
    throw new Error("nowSeconds must be a valid UNIX timestamp in seconds");
  }
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" }), "utf8").toString("base64url");
  // Backdate iat by 60s and cap exp at +540s so total lifetime stays at GitHub's 600s ceiling under clock drift.
  const payload = Buffer.from(
    JSON.stringify({
      iat: input.nowSeconds - JWT_CLOCK_SKEW_SECONDS,
      exp: input.nowSeconds + JWT_EXPIRES_IN_SECONDS,
      iss: input.appId,
    }),
    "utf8",
  ).toString("base64url");
  const signingInput = `${header}.${payload}`;
  const signature = sign("RSA-SHA256", Buffer.from(signingInput, "ascii"), input.privateKey).toString("base64url");
  return `${signingInput}.${signature}`;
}

async function readBoundedText(
  response: Response,
  maxBytes: number,
): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
  if (response.body === null) return { ok: true, text: "" };
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return { ok: false, error: `GitHub API response exceeded ${maxBytes} bytes` };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return { ok: true, text: Buffer.concat(chunks, total).toString("utf8") };
}

export async function exchangeInstallationToken(
  config: ReviewerTokenConfig,
  deps: Pick<ReviewerTokenDeps, "fetch" | "nowSeconds" | "timeoutMs">,
  knownSecrets: readonly string[] = [],
): Promise<{ ok: true; token: string } | { ok: false; error: string }> {
  let jwt: string;
  try {
    jwt = createGitHubAppJwt({
      appId: config.appId,
      privateKey: config.privateKey,
      nowSeconds: deps.nowSeconds(),
    });
  } catch {
    return { ok: false, error: "failed to sign GitHub App JWT" };
  }

  const secrets = [...knownSecrets, jwt];
  const endpointPath = `/app/installations/${config.installationId}/access_tokens`;
  let response: Response;
  try {
    response = await deps.fetch(`${config.apiBaseUrl}${endpointPath}`, {
      method: "POST",
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${jwt}`,
        "User-Agent": "bellwood-reviewer-gh-token",
        "X-GitHub-Api-Version": GITHUB_API_VERSION,
      },
      redirect: "manual",
      signal: AbortSignal.timeout(deps.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS),
    });
  } catch (error) {
    const rawReason = error instanceof Error ? error.message : "request failed";
    const detail = sanitizeUntrustedDetail(rawReason, secrets);
    return {
      ok: false,
      error: `GitHub API POST ${endpointPath} request failed${detail ? `: ${detail}` : ""}`,
    };
  }

  const bodyResult = await readBoundedText(response, MAX_RESPONSE_BYTES);
  if (!bodyResult.ok) {
    return { ok: false, error: `${bodyResult.error} (HTTP ${response.status})` };
  }

  if (!response.ok) {
    let detail = "";
    try {
      const parsed: unknown = JSON.parse(bodyResult.text);
      if (parsed !== null && typeof parsed === "object" && "message" in parsed && typeof parsed.message === "string") {
        detail = sanitizeUntrustedDetail(parsed.message, secrets);
      }
    } catch {
      // Omit non-JSON error bodies so proxy or gateway dumps cannot leak headers or tokens.
    }
    return {
      ok: false,
      error: `GitHub API POST ${endpointPath} failed with HTTP ${response.status}${detail ? `: ${detail}` : ""}`,
    };
  }

  let data: unknown;
  try {
    data = JSON.parse(bodyResult.text);
  } catch {
    return { ok: false, error: "GitHub API returned invalid JSON for installation access token" };
  }
  if (data === null || typeof data !== "object" || !("token" in data) || typeof data.token !== "string") {
    return { ok: false, error: "GitHub API response did not contain a string installation token" };
  }
  const token = data.token;
  if (token.length === 0 || /[\s\0]/u.test(token)) {
    return { ok: false, error: "GitHub API returned a malformed installation token" };
  }
  return { ok: true, token };
}

const defaultDeps: ReviewerTokenDeps = {
  fetch: (...args) => fetch(...args),
  nowSeconds: () => Math.floor(Date.now() / 1000),
  writeOut: (text) => {
    process.stdout.write(text);
  },
  writeErr: (text) => {
    process.stderr.write(text);
  },
};

export async function main(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  deps: ReviewerTokenDeps = defaultDeps,
): Promise<number> {
  const knownSecrets = collectSecretFragments(env.GH_REVIEWER_PRIVATE_KEY_B64);
  const fail = (message: string): number => {
    deps.writeErr(`reviewer-gh-token: ${redactSecrets(message, knownSecrets)}\n`);
    return 1;
  };

  if (argv.length > 0) {
    return fail(
      "unexpected CLI arguments; set GH_REVIEWER_APP_ID, GH_REVIEWER_INSTALLATION_ID, and GH_REVIEWER_PRIVATE_KEY_B64 in the environment",
    );
  }

  const parsed = parseReviewerTokenConfig(env);
  if (!parsed.ok) return fail(parsed.error);

  const exchanged = await exchangeInstallationToken(parsed.config, deps, knownSecrets);
  if (!exchanged.ok) return fail(exchanged.error);

  deps.writeOut(`${exchanged.token}\n`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = await main(process.argv.slice(2), process.env);
}
