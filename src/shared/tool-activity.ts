import type { TurnId } from "./turn.ts";
import { TOOL_ACTIVITY_NAME } from "./limits.ts";

export type Outcome = "completed" | "failed" | "cancelled" | "received";
export interface ToolFact {
  action: "read" | "list" | "search" | "web" | "open" | "find" | "query" | "command" | "edit" | "write" | "tool";
  target?: string;
  name?: string;
  server?: string;
  tool?: string;
}
export interface ToolRecord {
  fact: ToolFact;
  outcome?: Outcome;
}
export interface LiveActivity {
  id: number;
  fact: ToolFact;
  toolUses?: number;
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

export function toolUseCount(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export function publicFact(fact: ToolFact): ToolFact {
  switch (fact?.action) {
    case "read":
    case "write":
    case "edit":
      return { action: fact.action, target: activityFile(fact.target) };
    case "open":
    case "find":
      return { action: fact.action, target: fact.target && publicSites.has(fact.target) ? fact.target : undefined };
    case "query":
    case "web":
    case "command":
    case "list":
    case "search":
      return { action: fact.action };
    case "tool":
      return { action: "tool", name: toolIdentifier(fact.name), server: toolIdentifier(fact.server), tool: toolIdentifier(fact.tool) };
    default:
      return { action: "tool" };
  }
}
