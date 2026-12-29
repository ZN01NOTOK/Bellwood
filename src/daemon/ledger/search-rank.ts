import { createHash } from "node:crypto";
import { HUB_SEARCH_INDEX_BYTES } from "../../shared/limits.ts";
import { openDatabase } from "../store/db.ts";
import type { Document, Ref, Source } from "./search-sources.ts";

export function normalize(text: string) {
  return text.normalize("NFKC").toLowerCase().replace(/ς/gu, "σ");
}

// Decimal tokens survive the Porter stemmer unchanged, including punctuation and emoji.
function literal(text: string) {
  let result = "";
  for (const ch of text) result += ch.codePointAt(0) + " ";
  return result;
}

export function identifierText(text: string) {
  return text.normalize("NFKC").replace(/[^A-Za-z]+/gu, s => " ".repeat(s.length)).replace(/([a-z])([A-Z])/gu, "$1\t$2");
}

const segmenter = new Intl.Segmenter("und", { granularity: "word" });

export function alternatives(word: string): { match: string; parts?: string[] } | undefined {
  if (/^[a-zA-Z_ ]+$/u.test(word.normalize("NFKC"))) {
    const terms = identifierText(word).trim();
    if (terms) return { match: 'words:"' + terms + '"' };
  }
  if (!/^[\p{L}\p{M} ]+$/u.test(word)) return;
  const parts = Array.from(segmenter.segment(normalize(word))).filter(s => s.isWordLike).map(s => s.segment);
  if (parts.length > 1 && (word.includes(" ") || parts.every(s => [...s].length > 1))) {
    return { parts, match: parts.map(s => 'chars:"' + literal(s) + '"').join(" AND ") };
  }
}

export function digest(doc: Document) {
  return createHash("sha256").update(JSON.stringify(doc.hit.kind === "worker" ? { ...doc, hit: { ...doc.hit, status: undefined } } : doc)).digest("base64url");
}

export type Request =
  | { start: string; corpus: string; appendTo?: string }
  | { batch: Source[] }
  | { keywords: string[]; limit: number; offset: number };
export type Ranked = {
  version: string; uncertain: boolean; total: number; direct: number; counts: number[];
  matches: (Ref & { hash: string; exact: number; mask: number })[];
};
export type Response = Ranked | "ready" | "build" | "added" | "full" | "corrupt";

const SQLITE_FULL = 13, SQLITE_CORRUPT = 11, SQLITE_NOTADB = 26;

function build() {
  const db = openDatabase(":memory:");
  let hash = createHash("sha256");
  let workers = createHash("sha256");
  let generation = 0;
  let reconcile = false;
  let version = "";
  try {
    db.exec(`PRAGMA temp_store=MEMORY;
      PRAGMA max_page_count=${Math.floor(HUB_SEARCH_INDEX_BYTES / db.get<{ page_size: number }>("PRAGMA page_size")!.page_size)};
      CREATE VIRTUAL TABLE docs USING fts5(chars, words, content='', contentless_delete=1, tokenize='porter ascii');
      CREATE VIRTUAL TABLE hints USING fts5(chars, words, content='', tokenize='porter ascii');
      CREATE TABLE refs(worker, id, field, hash, at, anchor, seen, UNIQUE(worker,id,field));
      CREATE TABLE hits(doc INTEGER PRIMARY KEY, mask, direct_mask, score);`);
  } catch (error) {
    db.close();
    throw error;
  }

  function begin(append: boolean) {
    version = "";
    reconcile = !append && generation > 0;
    if (append) return;
    hash = createHash("sha256");
    workers = createHash("sha256");
    generation++;
    if (generation > 1) db.exec("INSERT INTO hints(hints) VALUES('delete-all')");
  }

  function add(batch: Source[]) {
    db.transaction(() => {
      for (const doc of batch) {
        // Unknown actors must never affect owner-only BM25 statistics.
        if ("hint" in doc) {
          db.run("INSERT INTO hints(chars,words) VALUES(?,?)", literal(normalize(doc.text)), identifierText(doc.text));
          continue;
        }
        const fingerprint = digest(doc);
        const { worker, id, field } = doc.ref;
        (worker ? workers : hash).update(fingerprint);
        if (reconcile && db.run("UPDATE refs SET seen=? WHERE worker=? AND id=? AND field=? AND hash=?",
          generation, worker, id, field, fingerprint).changes) continue;
        if (reconcile) db.run("DELETE FROM docs WHERE rowid=(SELECT rowid FROM refs WHERE worker=? AND id=? AND field=?)", worker, id, field);
        const { lastInsertRowid } = db.run("INSERT OR REPLACE INTO refs VALUES(?,?,?,?,?,?,?)",
          worker, id, field, fingerprint, doc.hit.createdAt, doc.anchor, generation);
        db.run("INSERT INTO docs(rowid,chars,words) VALUES(?,?,?)", lastInsertRowid, literal(normalize(doc.text)), identifierText(doc.text));
      }
    });
  }

  function rank(keywords: string[], limit: number, offset: number): Ranked {
    if (!version) {
      if (reconcile) {
        db.run("DELETE FROM docs WHERE rowid IN (SELECT rowid FROM refs WHERE seen!=?)", generation);
        db.run("DELETE FROM refs WHERE seen!=?", generation);
      }
      // Appending chat after workers must give the same cursor version as a cold build.
      version = hash.copy().update(workers.copy().digest()).digest("base64url");
    }
    db.exec("DELETE FROM hits");
    let uncertain = false;
    db.transaction(() => keywords.forEach((word, i) => {
      const bit = 1 << i;
      const match = (phrase: string, direct: boolean) => {
        uncertain ||= !!db.get("SELECT 1 FROM hints WHERE hints MATCH ? LIMIT 1", phrase);
        db.run(
          `INSERT INTO hits SELECT rowid, ?, ?, bm25(docs) FROM docs WHERE docs MATCH ?
           ON CONFLICT(doc) DO UPDATE SET mask=mask|excluded.mask, direct_mask=direct_mask|excluded.direct_mask,
             score=score+CASE WHEN (mask & excluded.mask)=0 THEN excluded.score ELSE 0 END`, bit, direct ? bit : 0, phrase);
      };
      match('chars:"' + literal(normalize(word)) + '"', true);
      const expanded = alternatives(word);
      if (expanded) match(expanded.match, false);
    }));
    db.exec(`DELETE FROM hits WHERE doc IN (
      SELECT q.rowid FROM refs a JOIN hits reply ON reply.doc=a.rowid
      JOIN refs q ON q.worker=0 AND q.id=a.id AND q.field='body' JOIN hits question ON question.doc=q.rowid
      WHERE a.field='answer' AND (reply.mask & question.mask)=question.mask
        AND (reply.direct_mask & question.direct_mask)=question.direct_mask)`);
    const counts = keywords.map((_, i) => db.get<{ n: number }>("SELECT count(*) n FROM hits WHERE mask & ?", 1 << i)!.n);
    const stats = db.get<{ total: number; direct: number }>("SELECT count(*) total, count(*) FILTER (WHERE direct_mask<>0) direct FROM hits")!;
    const matches = db.all<Ranked["matches"][number]>(
      `SELECT worker,id,field,hash,direct_mask<>0 AS exact,mask FROM hits JOIN refs ON refs.rowid=doc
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
  let full: string | undefined;
  function execute(request: Request): Response {
    if ("start" in request) {
      if (request.start === full) return "full";
      full = undefined;
      if (request.start === key) return "ready";
      if (corpus !== request.corpus) close();
      if (request.appendTo !== undefined && request.appendTo !== key) throw new Error("Index base changed");
      corpus = request.corpus;
      building = request.start;
      key = undefined;
      current ??= build();
      current.begin(request.appendTo !== undefined);
      return "build";
    }
    if (!current) throw new Error("No active index");
    if ("batch" in request) {
      current.add(request.batch);
      return "added";
    }
    const result = current.rank(request.keywords, request.limit, request.offset);
    key = building;
    return result;
  }

  function run(request: Request): Response {
    try {
      return execute(request);
    } catch (error) {
      close();
      const code = (error as { errcode?: number } | null)?.errcode;
      if (typeof code !== "number") throw error;
      switch (code & 0xff) {
        case SQLITE_FULL:
          if (!("keywords" in request)) full = building;
          return "full";
        case SQLITE_CORRUPT:
        case SQLITE_NOTADB:
          return "corrupt";
        default: throw error;
      }
    }
  }
  return { run, close };
}
