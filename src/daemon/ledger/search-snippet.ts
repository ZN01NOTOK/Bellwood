import { HUB_SEARCH_SNIPPET_CHARS } from "../../shared/limits.ts";
import { openDatabase } from "../store/db.ts";
import { alternatives, identifierText, normalize } from "./search-rank.ts";

const clusters = new Intl.Segmenter("und", { granularity: "grapheme" });

function find(text: string, terms: readonly string[]) {
  let best: [number, number] | undefined;
  for (const term of terms) {
    const start = text.indexOf(term);
    if (start >= 0 && (!best || start < best[0])) best = [start, start + term.length];
  }
  return best;
}

// Contentless FTS cannot highlight. Replay only a long expanded hit with the same stemmer.
function expanded(text: string, words: readonly string[]): [number, number] | undefined {
  for (const word of words) {
    const expansion = alternatives(word);
    if (!expansion) continue;
    if (expansion.parts) return find(normalize(text), expansion.parts);
    const db = openDatabase(":memory:");
    try {
      db.exec("CREATE VIRTUAL TABLE hit USING fts5(words, tokenize='porter ascii')");
      db.run("INSERT INTO hit VALUES(?)", identifierText(text));
      const row = db.get<{ marked: string }>("SELECT highlight(hit,0,'[',']') marked FROM hit WHERE hit MATCH ?", expansion.match);
      if (row) {
        const marked = row.marked.replaceAll("\t", "");
        const source = text.normalize("NFKC");
        const offset = (i: number) => normalize(source.slice(0, i)).length;
        return [offset(marked.indexOf("[")), offset(marked.indexOf("]") - 1)];
      }
    } finally { db.close(); }
  }
}

// A compatibility character can cover several normalized positions and vice versa.
function originalSpan(text: string, start: number, end: number) {
  const segments = clusters.segment(text);
  let position = 0;
  let index = 0;
  function locate(target: number, after: boolean) {
    while (index < text.length) {
      const edge = segments.containing(index + HUB_SEARCH_SNIPPET_CHARS)?.index ?? text.length;
      if (edge > index) {
        const next = position + normalize(text.slice(index, edge)).length;
        if (next <= target) {
          index = edge;
          position = next;
          continue;
        }
      }
      const { segment } = segments.containing(index)!;
      const next = position + normalize(segment).length;
      if (next > target) return after ? index + segment.length : index;
      index += segment.length;
      position = next;
    }
    return index;
  }
  return [locate(start, false), locate(end - 1, true)] as const;
}

export function snippetOf(text: string, keywords: readonly string[], size = HUB_SEARCH_SNIPPET_CHARS): string {
  const source = text.replace(/\s+/gu, " ");
  const chars = [...source];
  if (chars.length <= size) return source.trim();
  const direct = find(normalize(text), keywords.map(normalize));
  const span = direct ?? expanded(text, keywords);
  let center = 0;
  let length = 0;
  if (span) {
    const [start, end] = originalSpan(text, ...span);
    center = [...text.slice(0, start).replace(/\s+/gu, " ")].length;
    length = [...text.slice(start, end).replace(/\s+/gu, " ")].length;
  }
  const from = Math.max(0, Math.min(chars.length - size, center - Math.floor(Math.max(0, size - length) / 2)));
  return (from ? "…" : "") + chars.slice(from, from + size).join("").trim() + (from + size < chars.length ? "…" : "");
}
