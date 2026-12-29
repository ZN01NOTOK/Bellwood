import { createHash } from "node:crypto";
import { HUB_SEARCH_INDEX_BYTES } from "../../shared/limits.ts";
import { openDatabase } from "../store/db.ts";
import type { Document, Ref } from "./search-sources.ts";

export function normalize(text: string) {
  return text.normalize("NFKC").toLowerCase().replace(/ς/gu, "σ");
}

// Decimal tokens survive the Porter stemmer unchanged, including punctuation and emoji.
function literal(text: string) {
  let result = "";
  for (const ch of text) result += ch.codePointAt(0) + " ";
  return result;
}

function identifiers(text: string) {
  return text.normalize("NFKC").replace(/([a-z])([A-Z])/gu, "$1 $2").replace(/[^A-Za-z]+/gu, " ").trim().toLowerCase();
}

const segmenter = new Intl.Segmenter("und", { granularity: "word" });

function alternatives(word: string) {
  if (/^[a-zA-Z_ ]+$/u.test(word.normalize("NFKC"))) {
    const terms = identifiers(word);
    if (terms) return 'words:"' + terms + '"';
  }
  if (!/^[\p{L}\p{M} ]+$/u.test(word)) return;
  const parts = Array.from(segmenter.segment(normalize(word))).filter(s => s.isWordLike);
  if (parts.length > 1 && (word.includes(" ") || parts.every(s => [...s.segment].length > 1))) return parts.map(s => 'chars:"' + literal(s.segment) + '"').join(" AND ");
}

export function digest(doc: Document) {
  return createHash("sha256").update(JSON.stringify(doc)).digest("base64url");
}

export type Request =
  | { start: string; corpus: string }
  | { batch: Document[]; uncertain: boolean }
  | { keywords: string[]; limit: number; offset: number };
export type Ranked = {
  version: string; uncertain: boolean; total: number; direct: number; counts: number[];
  matches: (Ref & { hash: string; exact: number })[];
};
export type Response = Ranked | "ready" | "build" | "added";

function build() {
  const db = openDatabase(":memory:");
  let hash = createHash("sha256");
  let generation = 0;
  let version = "";
  let uncertain = false;
  try {
    db.exec(`PRAGMA temp_store=MEMORY;
      PRAGMA max_page_count=${Math.floor(HUB_SEARCH_INDEX_BYTES / db.get<{ page_size: number }>("PRAGMA page_size")!.page_size)};
      CREATE VIRTUAL TABLE docs USING fts5(chars, words, content='', contentless_delete=1, tokenize='porter ascii');
      CREATE TABLE refs(worker, id, field, hash, at, anchor, seen, UNIQUE(worker,id,field));
      CREATE TABLE hits(doc INTEGER PRIMARY KEY, mask, exact, score);`);
  } catch (error) {
    db.close();
    throw error;
  }

  function begin() {
    hash = createHash("sha256");
    generation++;
    uncertain = false;
    version = "";
  }

  function add(batch: Document[], warning: boolean) {
    uncertain ||= warning;
    db.transaction(() => {
      for (const doc of batch) {
        const fingerprint = digest(doc);
        hash.update(fingerprint);
        const { worker, id, field } = doc.ref;
        if (generation > 1 && db.run("UPDATE refs SET seen=? WHERE worker=? AND id=? AND field=? AND hash=?",
          generation, worker, id, field, fingerprint).changes) continue;
        if (generation > 1) db.run("DELETE FROM docs WHERE rowid=(SELECT rowid FROM refs WHERE worker=? AND id=? AND field=?)", worker, id, field);
        const { lastInsertRowid } = db.run("INSERT OR REPLACE INTO refs VALUES(?,?,?,?,?,?,?)",
          worker, id, field, fingerprint, doc.hit.createdAt, doc.anchor, generation);
        db.run("INSERT INTO docs(rowid,chars,words) VALUES(?,?,?)", lastInsertRowid, literal(normalize(doc.text)), identifiers(doc.text));
      }
    });
  }

  function rank(keywords: string[], limit: number, offset: number): Ranked {
    if (!version) {
      db.run("DELETE FROM docs WHERE rowid IN (SELECT rowid FROM refs WHERE seen!=?)", generation);
      db.run("DELETE FROM refs WHERE seen!=?", generation);
      version = hash.digest("base64url");
    }
    db.exec("DELETE FROM hits");
    db.transaction(() => keywords.forEach((word, i) => {
      const bit = 1 << i;
      const match = (phrase: string, exact: number) => db.run(
        `INSERT INTO hits SELECT rowid, ?, ?, bm25(docs) FROM docs WHERE docs MATCH ?
         ON CONFLICT(doc) DO UPDATE SET mask=mask|excluded.mask, exact=max(exact,excluded.exact),
           score=score+CASE WHEN (mask & excluded.mask)=0 THEN excluded.score ELSE 0 END`, bit, exact, phrase);
      match('chars:"' + literal(normalize(word)) + '"', 1);
      const expanded = alternatives(word);
      if (expanded) match(expanded, 0);
    }));
    db.exec(`DELETE FROM hits WHERE doc IN (
      SELECT q.rowid FROM refs a JOIN hits reply ON reply.doc=a.rowid
      JOIN refs q ON q.worker=0 AND q.id=a.id AND q.field='body' JOIN hits question ON question.doc=q.rowid
      WHERE a.field='answer' AND (reply.mask & question.mask)=question.mask AND reply.exact>=question.exact)`);
    const counts = keywords.map((_, i) => db.get<{ n: number }>("SELECT count(*) n FROM hits WHERE mask & ?", 1 << i)!.n);
    const stats = db.get<{ total: number; direct: number }>("SELECT count(*) total, coalesce(sum(exact),0) direct FROM hits")!;
    const matches = db.all<Ranked["matches"][number]>(
      `SELECT worker,id,field,hash,exact FROM hits JOIN refs ON refs.rowid=doc
       ORDER BY exact DESC,score,at DESC,anchor DESC,worker DESC,id DESC,field LIMIT ? OFFSET ?`, limit, offset);
    return { version, uncertain, counts, matches, ...stats };
  }
  return { begin, add, rank, close: db.close };
}

export function ranker() {
  let current: ReturnType<typeof build> | undefined;
  let key: string | undefined;
  function close() {
    current?.close();
    current = undefined;
    key = undefined;
  }
  let building: string;
  let corpus: string;
  function run(request: Request): Response {
    if ("start" in request) {
      if (request.start === key) return "ready";
      if (corpus !== request.corpus) close();
      corpus = request.corpus;
      building = request.start;
      key = undefined;
      current ??= build();
      current.begin();
      return "build";
    }
    if (!current) throw new Error("No active index");
    if ("batch" in request) {
      current.add(request.batch, request.uncertain);
      return "added";
    }
    const result = current.rank(request.keywords, request.limit, request.offset);
    key = building;
    return result;
  }
  return { run, close };
}
