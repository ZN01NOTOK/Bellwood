const FRONT = /^\s*---\r?\n(.*?)\r?\n\s*---[^\S\n]*\r?\n/su;
const REMARKS = /^\s*%%.*$/gmu;
/** The kinds that have a title line. Elsewhere a line that starts with this word is a node. */
const WITH_TITLE = /^\s*(?:pie|gantt|xychart|quadrantChart|sequenceDiagram|journey|timeline|C4|radar|packet|venn|treemap)/u;
const TITLE_LINE = /^\s*(?:pie\s+(?:showData\s+)?)?title:?\s+(.+)$/mu;

const lineIn = (text: string): string | undefined => TITLE_LINE.exec(text)?.[1]?.trim().replace(/^(["'])(.*)\1$/u, "$2");

function mermaidTitle(source: string): string | undefined {
  const front = FRONT.exec(source);
  const body = source.slice(front?.[0].length ?? 0).replace(REMARKS, "");
  return (WITH_TITLE.test(body) && lineIn(body)) || (front ? lineIn(front[1]!) : undefined);
}

/** What a chart calls itself, or the language it is written in. */
export function chartTitleOf(language: string, source: string): string {
  try {
    const { title } = JSON.parse(source) as { title?: unknown };
    const named = typeof title === "object" && title !== null && "text" in title ? title.text : title;
    const text = Array.isArray(named) ? named.join(" ") : named;
    return typeof text === "string" && text.trim() !== "" ? text.trim() : language;
  } catch {
    return mermaidTitle(source) || language;
  }
}
