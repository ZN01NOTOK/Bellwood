const NAMED = /^\s*(?:pie\s+(?:showData\s+)?)?title:?\s+(.+)$/mu;

/** What a chart calls itself, or the language it is written in. */
export function chartTitleOf(language: string, source: string): string {
  try {
    const { title } = JSON.parse(source) as { title?: unknown };
    const text = typeof title === "object" && title !== null ? (title as { text?: unknown }).text : title;
    if (typeof text === "string" && text.trim() !== "") return text.trim();
  } catch {
    const named = NAMED.exec(source)?.[1]?.trim().replace(/^["']|["']$/gu, "");
    if (named) return named;
  }
  return language;
}
