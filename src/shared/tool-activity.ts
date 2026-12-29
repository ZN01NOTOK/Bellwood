import type { TurnId } from "./turn.ts";
import { TOOL_ACTIVITY_NAME, TOOL_ACTIVITY_TEXT } from "./limits.ts";

export type Outcome = "completed" | "failed" | "cancelled" | "received";
export interface ToolFact {
  action: "read" | "list" | "search" | "web" | "open" | "find" | "query" | "command" | "edit" | "write" | "tool";
  target?: string;
}
export interface ToolRecord {
  label: string;
  outcome?: Outcome;
}
export interface LiveActivity {
  id: number;
  label: string;
  startedAt: number | null;
  background: boolean;
}
export interface ActivitySnapshot {
  turnId: TurnId | null;
  version: number;
  items: LiveActivity[];
  total: number;
  more?: true;
  background: number;
}

const privateText = /secret|token|credential|password|passwd|private|bearer|authorization|cookie|session|apikey|api[-_ ]key|access[-_ ]key|ssh|^sk[-_]|[a-z0-9]{24}|\d{6}/i;

export function toolIdentifier(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > TOOL_ACTIVITY_NAME || privateText.test(value)) return;
  if (/^[A-Za-z][A-Za-z0-9_-]*$/.test(value)) return value;
}

export function activityFile(value: unknown): string | undefined {
  if (typeof value !== "string" || /[?#\p{C}]/u.test(value) || value.includes("://")) return;
  const file = value.split(/[\\/]/).at(-1);
  if (!file || file.length > TOOL_ACTIVITY_NAME || privateText.test(file) || /(?:^|\.)env(?:\.|$)|\.(?:key|pem|pfx|p12)$/i.test(file)) return;
  if (/^[\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)*$/u.test(file)) return file;
}

// Only exact public hosts qualify. A registrable suffix alone cannot rule out private tenants.
const publicSites = new Set(["example.com", "github.com", "docs.github.com", "developer.mozilla.org", "nodejs.org", "www.w3.org", "wikipedia.org", "en.wikipedia.org"]);
export function activitySite(value: unknown): string | undefined {
  if (typeof value !== "string" || !/^https?:\/\/[a-z0-9.-]+(?::\d+)?(?:[/?#]|$)/i.test(value) || !URL.canParse(value)) return;
  const host = new URL(value).hostname;
  if (publicSites.has(host)) return host;
}

// Accept short activity phrases only from native display fields, never from output or arbitrary arguments.
export function activityTitle(value: unknown): string | null {
  if (typeof value !== "string" || value.length > TOOL_ACTIVITY_TEXT || privateText.test(value)) return null;
  if (!/^[A-Z][a-z]+ing(?: [a-z]+){1,8}(?: \d+ of \d+)?$/.test(value)) return null;
  const count = /(\d+) of (\d+)$/.exec(value);
  if (count && (!Number(count[2]) || Number(count[1]) > Number(count[2]))) return null;
  return value;
}
