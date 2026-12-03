import { utf8Bytes } from "./domain.ts";
import { ENV_HUB_SESSION_GRANT, ENV_HUB_SOCK, ENV_HUB_TOKEN } from "./hub.ts";
import {
  ENV_HOME,
  ENV_PORT,
  ENV_SESSION_OWNER_TAG,
  MEMORY_ENV_KEY_MAX_CHARS,
  MEMORY_ENV_MAX_BYTES,
  MEMORY_ENV_MAX_VARS,
  MEMORY_ENV_VALUE_MAX_BYTES,
} from "./limits.ts";
import type { MemoryEnvEntry } from "./memory.ts";

const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const PLAIN_VALUE_RE = /^[A-Za-z0-9_./:@%+=,-]+$/;
const RESERVED_KEYS_LOWER = new Set(
  [ENV_HUB_TOKEN, ENV_HUB_SESSION_GRANT, ENV_HUB_SOCK, ENV_SESSION_OWNER_TAG, ENV_HOME, ENV_PORT].map((k) => k.toLowerCase()),
);

export function checkMemoryEnvKey(raw: string): string | null {
  if (typeof raw !== "string") return "Environment variable name must be a string";
  if (raw.length === 0) return "Environment variable name can't be empty";
  if (raw.length > MEMORY_ENV_KEY_MAX_CHARS) {
    return `Environment variable name must be ${MEMORY_ENV_KEY_MAX_CHARS} characters or fewer`;
  }
  if (!ENV_KEY_RE.test(raw)) {
    return `Invalid environment variable name "${raw}": use letters, digits, and underscores starting with a letter or _`;
  }
  if (RESERVED_KEYS_LOWER.has(raw.toLowerCase())) {
    return `Environment variable "${raw}" is reserved by the runtime and can't be overridden`;
  }
  return null;
}

export function checkMemoryEnvEntries(entries: readonly MemoryEnvEntry[]): string | null {
  if (!Array.isArray(entries)) return "Environment variables must be a list";
  if (entries.length > MEMORY_ENV_MAX_VARS) {
    return `At most ${MEMORY_ENV_MAX_VARS} environment variables are allowed per owner`;
  }
  const seen = new Set<string>();
  for (const entry of entries) {
    if (typeof entry !== "object" || entry === null) return "Invalid environment variable entry";
    const keyErr = checkMemoryEnvKey(entry.key);
    if (keyErr !== null) return keyErr;
    const lower = entry.key.toLowerCase();
    if (seen.has(lower)) return `Duplicate environment variable name "${entry.key}"`;
    seen.add(lower);
    if (typeof entry.value !== "string") return `Value for "${entry.key}" must be a string`;
    if (entry.value.includes("\0")) return `Value for "${entry.key}" can't contain NUL bytes`;
    if (utf8Bytes(entry.value) > MEMORY_ENV_VALUE_MAX_BYTES) {
      return `Value for "${entry.key}" exceeds ${MEMORY_ENV_VALUE_MAX_BYTES} bytes`;
    }
  }
  const formatted = formatMemoryEnvFile(entries);
  if (utf8Bytes(formatted) > MEMORY_ENV_MAX_BYTES) {
    return `Total .env size exceeds ${MEMORY_ENV_MAX_BYTES} bytes`;
  }
  return null;
}

function unescapeDoubleQuoted(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (ch === "\\" && i + 1 < raw.length) {
      const next = raw[i + 1]!;
      if (next === "n") { out += "\n"; i++; continue; }
      if (next === "r") { out += "\r"; i++; continue; }
      if (next === "t") { out += "\t"; i++; continue; }
      if (next === '"' || next === "\\") { out += next; i++; continue; }
    }
    out += ch;
  }
  return out;
}

function escapeDoubleQuoted(value: string): string {
  return value
    .replaceAll("\\", "\\\\")
    .replaceAll('"', '\\"')
    .replaceAll("\n", "\\n")
    .replaceAll("\r", "\\r")
    .replaceAll("\t", "\\t");
}

export function formatMemoryEnvFile(entries: readonly MemoryEnvEntry[]): string {
  if (entries.length === 0) return "";
  return (
    entries
      .map(({ key, value }) =>
        value !== "" && PLAIN_VALUE_RE.test(value) ? `${key}=${value}` : `${key}="${escapeDoubleQuoted(value)}"`,
      )
      .join("\n") + "\n"
  );
}

export function parseMemoryEnvFile(raw: string): MemoryEnvEntry[] {
  const byLower = new Map<string, MemoryEnvEntry>();
  const order: string[] = [];
  for (const rawLine of raw.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    const withoutExport = trimmed.startsWith("export ") ? trimmed.slice("export ".length).trimStart() : trimmed;
    const eq = withoutExport.indexOf("=");
    if (eq <= 0) continue;
    const key = withoutExport.slice(0, eq).trim();
    if (checkMemoryEnvKey(key) !== null) continue;
    let valuePart = withoutExport.slice(eq + 1).trim();
    let value: string;
    if (valuePart.length >= 2 && valuePart.startsWith('"') && valuePart.endsWith('"')) {
      value = unescapeDoubleQuoted(valuePart.slice(1, -1));
    } else if (valuePart.length >= 2 && valuePart.startsWith("'") && valuePart.endsWith("'")) {
      value = valuePart.slice(1, -1);
    } else {
      const hashIdx = valuePart.indexOf(" #");
      if (hashIdx >= 0) valuePart = valuePart.slice(0, hashIdx).trimEnd();
      value = valuePart;
    }
    if (value.includes("\0") || utf8Bytes(value) > MEMORY_ENV_VALUE_MAX_BYTES) continue;
    const lower = key.toLowerCase();
    if (!byLower.has(lower)) order.push(lower);
    byLower.set(lower, { key, value });
  }
  return order.slice(0, MEMORY_ENV_MAX_VARS).map((k) => byLower.get(k)!);
}
