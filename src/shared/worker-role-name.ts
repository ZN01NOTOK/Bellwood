import { WORKER_ROLE_NAME_MAX_CHARS, WORKER_ROLE_SUMMARY_MAX_CHARS } from "./limits.ts";

const CONTROL_CHARS_RE = /[\r\n\p{Cc}\p{Cf}]/u;
const WHITESPACE_RE = /\s/u;
const PATH_SEP_RE = /[/\\]/u;
const BRACKETS_OR_PARENS_RE = /[()（）[\]【】{}｛｝]/u;
const PARENS_RE = /[()（）]/u;
const DELIMITERS_RE = /[:：,，、]/u;

export function normalizeWorkerRoleName(raw: string): string {
  return raw.normalize("NFC");
}

export function sameWorkerRoleName(a: string, b: string): boolean {
  return normalizeWorkerRoleName(a) === normalizeWorkerRoleName(b);
}

export function checkWorkerRoleName(raw: string): string | null {
  if (typeof raw !== "string") return "Role name must be a string";
  const name = normalizeWorkerRoleName(raw);
  if (name.length === 0) return "Role name can't be empty";
  if (CONTROL_CHARS_RE.test(name)) return "Role name can't contain newlines or control characters";
  if (WHITESPACE_RE.test(name)) return "Role name can't contain whitespace";
  if (name.startsWith("-")) return "Role name can't start with -";
  if (PATH_SEP_RE.test(name)) return "Role name can't contain path separators";
  if (BRACKETS_OR_PARENS_RE.test(name)) return "Role name can't contain parentheses or brackets";
  if (DELIMITERS_RE.test(name)) return "Role name can't contain colons, commas, or 、";
  if ([...name].length > WORKER_ROLE_NAME_MAX_CHARS) {
    return `Role name must be ${WORKER_ROLE_NAME_MAX_CHARS} characters or fewer`;
  }
  return null;
}

export function normalizeWorkerRoleSummary(raw: string): string {
  return raw.normalize("NFC").trim();
}

export function checkWorkerRoleSummary(raw: string): string | null {
  if (typeof raw !== "string") return "Role summary must be a string";
  const normalized = raw.normalize("NFC");
  if (CONTROL_CHARS_RE.test(normalized)) return "Role summary must be a single line without control characters";
  const summary = normalized.trim();
  if (summary.length === 0) return "Role summary can't be empty";
  if (PARENS_RE.test(summary)) return "Role summary can't contain parentheses";
  if ([...summary].length > WORKER_ROLE_SUMMARY_MAX_CHARS) {
    return `Role summary must be ${WORKER_ROLE_SUMMARY_MAX_CHARS} characters or fewer`;
  }
  return null;
}
