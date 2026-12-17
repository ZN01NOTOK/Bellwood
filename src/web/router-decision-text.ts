const sentences = new Intl.Segmenter(undefined, { granularity: "sentence" });
// Only decorate a single plain-text line. The rest of the card always keeps its authored order.
const plainLine = /^[\p{L}\p{M}\p{N}\p{Zs}.,;:!?'"’“”，。：；？！、]+$/u;
const alternative = /(?:^|\n)\s*(?:or\b|alternatively\b|还是|或者)/iu;

export function routerDecisionText(question: string, context: string) {
  const verbatim = { title: question, detail: "", emphasized: false };
  if (!plainLine.test(question)) return verbatim;
  const first = sentences.segment(question).containing(0)?.segment.trimEnd() ?? "";
  const rest = question.slice(first.length);
  if (!/\S[?？]$/u.test(first) || (rest && !first.endsWith("？") && !/^\s/u.test(rest)) ||
    /[?？]/u.test(first.slice(0, -1) + rest + context) || alternative.test(rest) || alternative.test(context)) return verbatim;
  // Exact substrings, both rendered as plain text; no Markdown conversion or reordering.
  return { title: first, detail: rest, emphasized: true };
}
