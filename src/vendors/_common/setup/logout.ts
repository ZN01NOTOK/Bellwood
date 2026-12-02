import { PROVIDER_LOGOUT_TIMEOUT_MS } from "../../../shared/index.ts";
import { stripAnsi } from "./browser-capture.ts";
import { runShortSubcommand } from "./file-helpers.ts";

const ALREADY_SIGNED_OUT_RE =
  /\b(?:not logged in|not signed in|already logged out|already signed out|no stored credentials|no active session|not authenticated|no credentials found)\b/iu;

export function isAlreadySignedOutMessage(text: string): boolean {
  return ALREADY_SIGNED_OUT_RE.test(text);
}

export function isEnoentError(err: unknown): boolean {
  return err instanceof Error && (err as NodeJS.ErrnoException).code === "ENOENT";
}

export function formatLogoutFailure(vendorLabel: string, detail: string, code?: number | null): string {
  const clean = stripAnsi(detail).replace(/\s+/gu, " ").trim();
  if (clean !== "") return `${vendorLabel} sign-out failed: ${clean}`;
  return `${vendorLabel} sign-out exited with code ${code ?? "unknown"}`;
}

export interface LogoutSubcommandOptions {
  vendorLabel: string;
  program: string;
  args: readonly string[];
  cwd: string;
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
  purpose: string;
  hasRemainingCredentials?: () => boolean;
  ignoreNonZero?: (detail: string) => boolean;
}

export async function runLogoutSubcommand(options: LogoutSubcommandOptions): Promise<void> {
  const {
    vendorLabel,
    program,
    args,
    cwd,
    env,
    timeoutMs = PROVIDER_LOGOUT_TIMEOUT_MS,
    purpose,
    hasRemainingCredentials,
    ignoreNonZero,
  } = options;

  let res: { code: number | null; stdout: string; stderr: string };
  try {
    res = await runShortSubcommand(program, args, {
      cwd,
      ...(env !== undefined ? { env } : {}),
      timeoutMs,
      purpose,
    });
  } catch (err) {
    if (isEnoentError(err) && !hasRemainingCredentials?.()) return;
    throw new Error(formatLogoutFailure(vendorLabel, err instanceof Error ? err.message : String(err)));
  }

  if (res.code === 0) return;

  const detail = stripAnsi(res.stderr).trim() || stripAnsi(res.stdout).trim();
  if ((isAlreadySignedOutMessage(detail) || ignoreNonZero?.(detail) === true) && !hasRemainingCredentials?.()) {
    return;
  }
  throw new Error(formatLogoutFailure(vendorLabel, detail, res.code));
}
