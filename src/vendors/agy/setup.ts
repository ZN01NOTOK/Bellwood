import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { createInterface } from "node:readline";
import { posix, win32 } from "node:path";
import { applyEdits, modify, type FormattingOptions } from "jsonc-parser";
import { killChildAndWait, termGroupAfterExit } from "../../daemon/driver/process.ts";
import { buildChildEnv } from "../../daemon/driver/protocol.ts";
import { spawnOwnedProcess } from "../../daemon/platform/index.ts";
import { trackChild } from "../../daemon/process-ledger.ts";
import {
  compareVersions,
  parseVersion,
  PROVIDER_LOGOUT_TIMEOUT_MS,
  PROVIDER_VERSION_PROBE_TIMEOUT_MS,
  type ProviderAuthMethodDescriptor,
} from "../../shared/index.ts";
import type { AuthFlowHooks, VendorSetupAdapter, VendorSetupContext } from "../daemon-types.ts";
import { readJsoncObjectFile } from "../_common/sync/jsonc.ts";
import {
  createBrowserCaptureSession,
  extractAuthorizeUrlFromOutput,
  stripAnsi,
  type BrowserCaptureSession,
} from "../_common/setup/browser-capture.ts";
import { readBoundedJsonObject, runShortSubcommand, writePrivateFileAtomic } from "../_common/setup/file-helpers.ts";
import { formatLogoutFailure, isAlreadySignedOutMessage, isEnoentError } from "../_common/setup/logout.ts";
import { runCliAuthFlowProcess } from "../_common/setup/spawn-auth-process.ts";
import { parseCliVersionOutput } from "../_common/setup/version-probe.ts";
import { agyCliDataDir } from "./paths.ts";
import { AGY_LOGOUT_CLEANUP_RELS, AGY_OAUTH_CREDENTIAL_RELS } from "./spec.ts";

const AGY_POSIX_INSTALL_URL = "https://antigravity.google/cli/install.sh";
const AGY_WINDOWS_INSTALL_URL = "https://antigravity.google/cli/install.ps1";

const JSONC_FORMAT: FormattingOptions = {
  tabSize: 2,
  insertSpaces: true,
  eol: "\n",
};

const AGY_AUTH_METHODS: readonly ProviderAuthMethodDescriptor[] = [
  {
    id: "browser",
    kind: "browser_oauth",
    label: "Google Account",
    variants: [
      { id: "oauth-personal", label: "Personal Google" },
      { id: "oauth-business", label: "Gemini Enterprise" },
    ],
    manualInput: "code_or_callback",
  },
  {
    id: "api_key",
    kind: "api_key",
    label: "API key",
    placeholder: "AIza...",
  },
];

function joinByStyle(base: string, ...parts: string[]): string {
  return /^[A-Za-z]:/.test(base) || base.startsWith("\\\\") || base.includes("\\")
    ? win32.join(base, ...parts)
    : posix.join(base, ...parts);
}

// agy fails to start with modelProvider "gemini" when GEMINI_API_KEY is missing.
export function patchAgySettingsModelProvider(
  userHome: string,
  mode: "gemini" | "clear",
  platform: string = process.platform,
): void {
  const settingsPath = joinByStyle(agyCliDataDir(userHome), "settings.json");
  if (mode === "clear" && !existsSync(settingsPath)) return;

  const doc = readJsoncObjectFile(settingsPath);
  let content = doc.exists && doc.raw.trim() !== "" ? doc.raw : "{}\n";

  if (mode === "gemini") {
    const edits = modify(content, ["modelProvider"], "gemini", { formattingOptions: JSONC_FORMAT });
    content = applyEdits(content, edits);
  } else {
    if (doc.data.modelProvider !== "gemini") return;
    const edits = modify(content, ["modelProvider"], undefined, { formattingOptions: JSONC_FORMAT });
    content = applyEdits(content, edits);
  }

  if (!content.endsWith("\n")) content += "\n";
  writePrivateFileAtomic(settingsPath, content, platform);
}

function readAgyOauthEmail(userHome: string): string | null {
  for (const rel of AGY_OAUTH_CREDENTIAL_RELS) {
    const obj = readBoundedJsonObject(joinByStyle(userHome, rel));
    if (!obj) continue;
    for (const field of ["email", "account", "user_email"]) {
      const val = obj[field];
      if (typeof val === "string" && val.trim() !== "") return val.trim();
    }
  }
  return null;
}

function hasAgyOauthCredentialFile(userHome: string): boolean {
  return AGY_OAUTH_CREDENTIAL_RELS.some((rel) => existsSync(joinByStyle(userHome, rel)));
}

const HEADLESS_SSH_ENV_KEYS = new Set(["SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY"]);

// Older CLIs can treat an unknown subcommand as a prompt.
async function requireAgyLogin(
  program: string,
  cwd: string,
  env: Record<string, string | undefined>,
  signal: AbortSignal,
): Promise<void> {
  const { code, stdout, stderr } = await runShortSubcommand(program, ["--version"], {
    cwd, env, signal, timeoutMs: PROVIDER_VERSION_PROBE_TIMEOUT_MS, purpose: "probe:version:agy",
  });
  const version = code === 0 ? parseVersion(parseCliVersionOutput(`${stdout}\n${stderr}`) ?? "") : null;
  if (!version || compareVersions(version, { major: 1, minor: 5, patch: 28 }) < 0) {
    throw new Error("Update Antigravity CLI to 1.5.28 or later to sign in with agy login.");
  }
}

function isHeadlessLinuxEnv(platform: string, env: Readonly<Record<string, string | undefined>>): boolean {
  return platform === "linux" && !env.DISPLAY?.trim() && !env.WAYLAND_DISPLAY?.trim();
}

function isAgyNoBrowserError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /\bno browser is available\b/iu.test(msg);
}

// Browser capture intercepts openers, so clearing SSH_* and adding a placeholder DISPLAY bypasses agy's precheck without touching X11.
function prepareAgyAuthenticateEnv(env: Record<string, string>, platform: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (HEADLESS_SSH_ENV_KEYS.has(key.toUpperCase())) continue;
    out[key] = value;
  }
  if (platform === "linux" && !out.DISPLAY?.trim() && !out.WAYLAND_DISPLAY?.trim()) {
    out.DISPLAY = ":0";
  }
  return out;
}

interface AgyAcpRpcOptions {
  agyPath: string;
  cwd: string;
  baseEnv: Record<string, string | undefined>;
  platform: string;
  method: "authenticate" | "logout";
  params: Record<string, unknown>;
  hooks?: AuthFlowHooks;
  signal: AbortSignal;
}

function excludesBusinessLogin(result: unknown): boolean {
  const methods = (result as { authMethods?: unknown } | null)?.authMethods;
  if (!Array.isArray(methods) || methods.length === 0) return false;
  return methods.every((method) => {
    const id = typeof method?.id === "string" ? method.id.trim() : "";
    return id !== "" && id !== "oauth-business";
  });
}

function onAgyAcpMessage(
  msg: Record<string, unknown>,
  child: ChildProcessWithoutNullStreams,
  options: AgyAcpRpcOptions,
  finish: (err: Error | null) => void,
): void {
  const { method, params } = options;
  if (msg.id === 1) {
    if (msg.error) {
      const errObj = msg.error as { message?: unknown };
      finish(new Error(typeof errObj.message === "string" ? errObj.message : "ACP initialize failed"));
      return;
    }
    if (method === "authenticate" && params.methodId === "oauth-business" && excludesBusinessLogin(msg.result)) {
      finish(new Error("This version of Antigravity CLI does not support Gemini Enterprise sign-in."));
      return;
    }
    child.stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method,
        params,
      })}\n`,
    );
    return;
  }
  if (msg.id === 2) {
    if (msg.error) {
      const errObj = msg.error as { message?: unknown; data?: unknown };
      const detail =
        typeof errObj.data === "string" && errObj.data.trim() !== ""
          ? errObj.data.trim()
          : typeof errObj.message === "string"
            ? errObj.message
            : `ACP ${method} failed`;
      finish(new Error(detail));
      return;
    }
    finish(null);
  }
}

function driveAgyAcpRpc(
  options: AgyAcpRpcOptions,
  childEnv: Record<string, string>,
  capture: BrowserCaptureSession | null,
  emitUrl: (url: string) => void,
): Promise<void> {
  const { agyPath, cwd, method, signal } = options;
  return new Promise<void>((resolve, reject) => {
    let spawned: { child: ChildProcessWithoutNullStreams; detached: boolean };
    try {
      spawned = spawnOwnedProcess(agyPath, ["acp"], {
        cwd,
        env: childEnv,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (err) {
      reject(err instanceof Error ? err : new Error(String(err)));
      return;
    }

    const { child, detached } = spawned;
    trackChild(child, `provider:agy-acp:${method}`, { detached });
    child.once("exit", () => termGroupAfterExit(child));
    child.stdin.on("error", () => {});

    let stderrTail = "";
    let settled = false;

    const finish = (err: Error | null) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      rl.close();
      if (child.exitCode === null && child.signalCode === null) {
        void killChildAndWait(child).finally(() => (err ? reject(err) : resolve()));
      } else if (err) {
        reject(err);
      } else {
        resolve();
      }
    };

    const onAbort = () => {
      const reason = signal.reason;
      const err =
        reason instanceof Error && reason.name === "TimeoutError"
          ? new Error(`Antigravity ${method} timed out`)
          : new Error("cancelled");
      finish(err);
    };
    signal.addEventListener("abort", onAbort, { once: true });

    child.once("error", (err) => finish(err instanceof Error ? err : new Error(String(err))));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderrTail = (stderrTail + chunk).slice(-8192);
      capture?.pollOnce();
      const url = extractAuthorizeUrlFromOutput(stderrTail);
      if (url) emitUrl(url);
    });

    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on("line", (line) => {
      capture?.pollOnce();
      const trimmed = line.trim();
      if (trimmed === "") return;
      if (!trimmed.startsWith("{")) {
        const url = extractAuthorizeUrlFromOutput(trimmed);
        if (url) emitUrl(url);
        return;
      }
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        return;
      }
      onAgyAcpMessage(msg, child, options, finish);
    });

    child.once("close", (code, sig) => {
      if (settled) return;
      const cleanErr = stripAnsi(stderrTail).trim();
      finish(new Error(cleanErr || `Antigravity exited before completing ${method} (${sig ?? `code ${code}`})`));
    });

    child.stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: 1,
          clientCapabilities: {},
          clientInfo: { name: "fusa", version: "0.1.0" },
        },
      })}\n`,
    );
  });
}

async function runAgyAcpRpc(options: AgyAcpRpcOptions): Promise<void> {
  const { baseEnv, platform, hooks, signal } = options;
  if (signal.aborted) {
    const reason = signal.reason;
    if (reason instanceof Error && reason.name === "TimeoutError") {
      throw new Error(`Antigravity ${options.method} timed out`);
    }
    throw new Error("cancelled");
  }

  let urlEmitted = false;
  const emitUrl = (url: string) => {
    if (urlEmitted || !hooks) return;
    urlEmitted = true;
    hooks.onAuthorizeUrl(url);
  };

  const capture = hooks
    ? createBrowserCaptureSession({ platform, onUrl: emitUrl })
    : null;

  try {
    const cleanBase = buildChildEnv(baseEnv, undefined, platform as NodeJS.Platform);
    const childEnv = capture ? prepareAgyAuthenticateEnv(capture.applyEnv(cleanBase), platform) : cleanBase;
    await driveAgyAcpRpc(options, childEnv, capture, emitUrl);
  } finally {
    capture?.dispose();
  }
}

export const agySetupAdapter: VendorSetupAdapter = {
  installRecipe(platform) {
    if (platform === "win32") {
      return { kind: "powershell_script", scriptUrl: AGY_WINDOWS_INSTALL_URL };
    }
    return { kind: "posix_script", scriptUrl: AGY_POSIX_INSTALL_URL, shell: "bash" };
  },

  updateRecipe() {
    return { kind: "cli_subcommand", args: ["update"], fallbackToReinstall: true };
  },

  async inspectAuth(ctx) {
    if (ctx.secrets.has("agy", "GEMINI_API_KEY")) {
      return {
        accountSummary: "API key configured",
        canSignOut: true,
        methods: AGY_AUTH_METHODS,
      };
    }
    const email = readAgyOauthEmail(ctx.userHome);
    if (email) {
      return {
        accountSummary: email,
        canSignOut: true,
        methods: AGY_AUTH_METHODS,
      };
    }
    const hasOauthFile = hasAgyOauthCredentialFile(ctx.userHome);
    if (ctx.availability === "available" || hasOauthFile) {
      return {
        accountSummary: "Signed in",
        canSignOut: true,
        methods: AGY_AUTH_METHODS,
      };
    }
    return {
      accountSummary: null,
      canSignOut: false,
      methods: AGY_AUTH_METHODS,
    };
  },

  async startAuthFlow(ctx, input, hooks, signal) {
    if (input.methodId !== "browser") {
      throw new Error(`Unsupported Antigravity sign-in method: ${input.methodId}`);
    }
    const acpMethodId = input.variantId === "oauth-business" ? "oauth-business" : "oauth-personal";
    const baseEnv = ctx.env();
    const login = {
      program: ctx.executablePath(),
      cwd: ctx.userHome,
      baseEnv,
      platform: ctx.platform,
      purpose: "provider:auth:agy:login",
      hooks,
      signal,
    };
    const runHeadlessLogin = () =>
      runCliAuthFlowProcess({ ...login, args: ["acp", "--login"], captureBrowserUrl: false });

    // ACP may open a host-local onboarding page that a callback bridge cannot relay.
    const preferHeadlessLogin =
      acpMethodId === "oauth-personal" &&
      (input.remoteHint === true || input.loopbackBridge === true || isHeadlessLinuxEnv(ctx.platform, baseEnv));

    if (preferHeadlessLogin) {
      await runHeadlessLogin();
    } else if (
      acpMethodId === "oauth-personal" &&
      ctx.platform === "darwin" &&
      ![...HEADLESS_SSH_ENV_KEYS].some((key) => baseEnv[key]?.trim())
    ) {
      await requireAgyLogin(login.program, login.cwd, baseEnv, signal);
      await runCliAuthFlowProcess({ ...login, args: ["login"], hooks: { ...hooks, onUserInput: () => {} } });
    } else {
      let emittedUrl = false;
      const trackedHooks: AuthFlowHooks = {
        ...hooks,
        onAuthorizeUrl(url) {
          emittedUrl = true;
          hooks.onAuthorizeUrl(url);
        },
      };
      try {
        await runAgyAcpRpc({
          agyPath: login.program,
          cwd: ctx.userHome,
          baseEnv,
          platform: ctx.platform,
          method: "authenticate",
          params: { methodId: acpMethodId },
          hooks: trackedHooks,
          signal,
        });
      } catch (err) {
        if (acpMethodId === "oauth-personal" && !emittedUrl && !signal.aborted && isAgyNoBrowserError(err)) {
          await runHeadlessLogin();
        } else {
          throw err;
        }
      }
    }
    ctx.secrets.remove("agy", ["GEMINI_API_KEY"]);
    patchAgySettingsModelProvider(ctx.userHome, "clear", ctx.platform);
  },

  async saveApiKey(ctx, { apiKey }) {
    ctx.secrets.set("agy", { GEMINI_API_KEY: apiKey.trim() });
    patchAgySettingsModelProvider(ctx.userHome, "gemini", ctx.platform);
  },

  async signOut(ctx) {
    ctx.secrets.remove("agy");
    patchAgySettingsModelProvider(ctx.userHome, "clear", ctx.platform);

    let rpcError: unknown = null;
    if (ctx.installed()) {
      try {
        await runAgyAcpRpc({
          agyPath: ctx.executablePath(),
          cwd: ctx.userHome,
          baseEnv: ctx.env(),
          platform: ctx.platform,
          method: "logout",
          params: {},
          signal: AbortSignal.timeout(PROVIDER_LOGOUT_TIMEOUT_MS),
        });
      } catch (err) {
        rpcError = err;
      }
    }

    const cleanupErrors: string[] = [];
    for (const rel of AGY_LOGOUT_CLEANUP_RELS) {
      const filePath = joinByStyle(ctx.userHome, rel);
      try {
        rmSync(filePath, { force: true });
      } catch (err) {
        if (!isEnoentError(err)) {
          cleanupErrors.push(`${rel}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }

    if (cleanupErrors.length > 0) {
      throw new Error(formatLogoutFailure("Antigravity", cleanupErrors.join("; ")));
    }
    if (rpcError !== null) {
      const detail = rpcError instanceof Error ? rpcError.message : String(rpcError);
      const ignorable =
        (isEnoentError(rpcError) || isAlreadySignedOutMessage(detail)) && !hasAgyOauthCredentialFile(ctx.userHome);
      if (!ignorable) {
        throw new Error(formatLogoutFailure("Antigravity", detail));
      }
    }
  },
};
