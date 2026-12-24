export function computerIssue(writable: boolean, name?: string): string | null {
  if (writable) return null;
  return name ? `Can’t reach ${name}` : "Computer offline";
}
