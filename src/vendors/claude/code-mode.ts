export function canRequestClaudeCodeMode(vendor: string | undefined): boolean {
  return vendor === "claude";
}

export function claudeCodeCall(vendor: string, id: string): boolean {
  return canRequestClaudeCodeMode(vendor) && (id.startsWith("toolu_cc_") || id.startsWith("repl_"));
}
