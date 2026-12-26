export const REDACTED = "***";

const PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, `$1 ${REDACTED}`],
  [
    /((?:[A-Za-z0-9_-]*(?:token|secret|passw(?:or)?d|api[_-]?key|access[_-]?key|private[_-]?key|credential|auth)[A-Za-z0-9_-]*)["']?\s*[=:]\s*["']?)(?!\$\(|\$\{|\$[A-Za-z_]|\*\*\*)[^\s"'&;|)]{4,}/gi,
    `$1${REDACTED}`,
  ],
  [/(--[A-Za-z0-9-]*(?:token|secret|passw(?:or)?d|api-?key|access-?key|credential)[A-Za-z0-9-]*\s+)(?!-|\$)[^\s"';|&]{4,}/gi, `$1${REDACTED}`],
  [/(\s(?:-u|--user)\s+[^\s:]+:)[^\s]+/g, `$1${REDACTED}`],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,})\b/g, REDACTED],
  [/(\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:)[^\s/@]+@/gi, `$1${REDACTED}@`],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, REDACTED],
];

// Tools report shell source before Hub parses argv. Every valid check requires both flags, in any order.
export function containsTriggerCheck(text: string): boolean {
  if (!text.includes("-")) return false;
  const plain = text.replace(/[\\^`]\r?\n/g, "").replace(/["'`^]/g, "");
  const words = plain.replaceAll("\\", "");
  if (!/--check(?![\w-])/i.test(words)) return false;
  if (/--event(?![\w-])/i.test(words)) return true;
  // Protect incomplete Hub calls too, without requiring adjacent positional arguments.
  return (/\bhub\b/i.test(plain) || /\bhub\b/i.test(words)) && /\btrigger(?![\w.])/i.test(words) && /\b(?:add|edit|test)\b/i.test(words);
}

export function redactSecrets(text: string): string {
  if (containsTriggerCheck(text)) return REDACTED;
  return PATTERNS.reduce((acc, [pattern, replacement]) => acc.replace(pattern, replacement), text);
}
