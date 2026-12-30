import { createHash } from "node:crypto";
import type { KeywordWindow } from "./search-cursor.ts";
import { digest, normalize, type Ranked } from "./search-rank.ts";
import type { Source } from "./search-sources.ts";

type Match = Ranked["matches"][number];

export function* scanLiteral(rows: Iterable<Source | undefined>, state: KeywordWindow): Generator<void, Ranked> {
  const terms = state.keywords.map(normalize);
  const counts = terms.map(() => 0);
  const hash = createHash("sha256");
  const matches: Match[] = [];
  let total = 0;
  let uncertain = false;
  let question: Match | undefined;

  function add(match: Match) {
    if (total >= state.offset && matches.length < state.limit) matches.push(match);
    total++;
    for (let i = 0; i < terms.length; i++) if (match.mask & (1 << i)) counts[i]!++;
  }

  for (const doc of rows) {
    yield;
    if (!doc) continue;
    const text = normalize(doc.text);
    const mask = terms.reduce((bits, term, i) => text.includes(term) ? bits | (1 << i) : bits, 0);
    if ("hint" in doc) {
      uncertain ||= !!mask;
      continue;
    }
    const fingerprint = digest(doc);
    hash.update(fingerprint);
    const { worker, id, field } = doc.ref;
    // A card and its answer are adjacent in the source stream, even across read batches.
    if (question) {
      if (worker || id !== question.id || field !== "answer" || (mask & question.mask) !== question.mask) add(question);
      question = undefined;
    }
    if (!mask) continue;
    const match = { ...doc.ref, anchor: doc.anchor, mask, exact: 1, hash: fingerprint };
    if (!worker && field === "body") question = match;
    else add(match);
  }
  if (question) add(question);
  return { version: hash.digest("base64url"), counts, total, direct: total, uncertain, matches };
}
