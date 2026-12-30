import { createHash } from "node:crypto";
import { HUB_SEARCH_INDEX_BYTES, HUB_SEARCH_INDEX_SLOTS } from "../../shared/limits.ts";
import { IndexFull, SQLITE_FULL, availableBytes, checkDeadline, openIndex, reserveHits, sqliteCode, type IndexStorage } from "./search-budget.ts";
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
  | { start: string; corpus: string; base?: string; mode: "reuse" | "append" | "build"; deadline: number }
  | { batch: Source[] }
  | { keywords: string[]; limit: number; offset: number };
export type Ranked = {
  version: string; uncertain: boolean; total: number; direct: number; counts: number[];
  matches: (Ref & { anchor: number; hash: string; exact: number; mask: number })[];
};
export type Response = Ranked | "ready" | "append" | "build" | "added" | "full" | "corrupt";

export type Reply = { result: Response; evicted: string[] };

const SQLITE_CORRUPT = 11, SQLITE_NOTADB = 26;

function build(storage: IndexStorage) {
  const { db, transaction } = storage;
  let hash = createHash("sha256");
  let workers = createHash("sha256");
  let generation = 0;
  let reconcile = false;
  let version = "";
  db.exec(`PRAGMA temp_store=MEMORY;
      CREATE VIRTUAL TABLE docs USING fts5(chars, words, content='', contentless_delete=1, tokenize='porter ascii');
      CREATE VIRTUAL TABLE hints USING fts5(chars, words, content='', tokenize='porter ascii');
      CREATE TABLE refs(worker, id, field, hash, at, anchor, seen, UNIQUE(worker,id,field));
      CREATE TABLE hits(doc INTEGER PRIMARY KEY, mask, direct_mask, score);`);

  function begin(append: boolean) {
    version = "";
    reconcile = !append && generation > 0;
    if (append) return;
    hash = createHash("sha256");
    workers = createHash("sha256");
    generation++;
    if (generation > 1) db.exec("INSERT INTO hints(hints) VALUES('delete-all')");
  }

  function add(batch: Source[], recover: () => boolean, shared: boolean) {
    const saved = shared ? { hash: hash.copy(), workers: workers.copy() } : undefined;
    transaction(() => {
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
    }, () => {
      if (!saved || !recover()) return false;
      ({ hash, workers } = saved);
      return true;
    });
  }

  function score(keywords: string[]) {
    let uncertain = false;
    keywords.forEach((word, i) => {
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
    });
    db.exec(`DELETE FROM hits WHERE doc IN (
      SELECT q.rowid FROM refs a JOIN hits reply ON reply.doc=a.rowid
      JOIN refs q ON q.worker=0 AND q.id=a.id AND q.field='body' JOIN hits question ON question.doc=q.rowid
      WHERE a.field='answer' AND (reply.mask & question.mask)=question.mask
        AND (reply.direct_mask & question.direct_mask)=question.direct_mask)`);
    return uncertain;
  }

  function rank({ keywords, limit, offset }: Extract<Request, { keywords: string[] }>, reserve: () => void, recover: () => boolean): Ranked {
    const uncertain = transaction(() => {
      if (!version && reconcile) {
        db.run("DELETE FROM docs WHERE rowid IN (SELECT rowid FROM refs WHERE seen!=?)", generation);
        db.run("DELETE FROM refs WHERE seen!=?", generation);
      }
      db.exec("DELETE FROM hits");
      reserve();
      return score(keywords);
    }, recover);
    // Appending chat after workers must give the same cursor version as a cold build.
    version ||= hash.copy().update(workers.copy().digest()).digest("base64url");
    const counts = keywords.map((_, i) => db.get<{ n: number }>("SELECT count(*) n FROM hits WHERE mask & ?", 1 << i)!.n);
    const stats = db.get<{ total: number; direct: number }>("SELECT count(*) total, count(*) FILTER (WHERE direct_mask<>0) direct FROM hits")!;
    const matches = db.all<Ranked["matches"][number]>(
      `SELECT worker,id,field,anchor,hash,direct_mask<>0 AS exact,mask FROM hits JOIN refs ON refs.rowid=doc
       ORDER BY exact DESC,score,at DESC,anchor DESC,worker DESC,id DESC,field LIMIT ? OFFSET ?`, limit, offset);
    return { version, uncertain, counts, matches, ...stats };
  }
  return { ...storage, begin, add, rank };
}

type Slot = ReturnType<typeof build> & { key?: string };

export function ranker() {
  const frozen = new Map<string, Slot>();
  let current: Slot | undefined;
  let corpus = "";
  let building = "";
  let full: string | undefined;
  let deadline = Infinity;
  let evicted: string[] = [];

  function drop(name: string, notify = true) {
    frozen.get(name)!.db.close();
    frozen.delete(name);
    if (notify) evicted.push(name);
  }

  function forget(names: string[]) {
    for (const name of names) {
      if (name === corpus) {
        current?.db.close();
        current = undefined;
        full = undefined;
      } else if (frozen.has(name)) drop(name, false);
    }
    current?.cap(availableBytes(frozen));
  }

  function releaseFrozen() {
    for (const name of frozen.keys()) drop(name);
  }

  function close() {
    current?.db.close();
    current = undefined;
    full = undefined;
    releaseFrozen();
  }

  function recover() {
    checkDeadline(deadline);
    if (!frozen.size) return false;
    releaseFrozen();
    current?.cap(HUB_SEARCH_INDEX_BYTES);
    return true;
  }

  function create(): Slot {
    // Opening an incremental auto-vacuum database already allocates its first page.
    if (frozen.size && availableBytes(frozen) < frozen.values().next().value!.size) drop(frozen.keys().next().value!);
    const storage = openIndex();
    try {
      storage.cap(availableBytes(frozen));
      return build(storage);
    } catch (error) {
      storage.db.close();
      if (sqliteCode(error) === SQLITE_FULL && recover()) return create();
      throw error;
    }
  }

  function start(request: Extract<Request, { start: string }>): Response {
    deadline = request.deadline;
    checkDeadline(deadline);
    const switched = corpus !== request.corpus;
    if (switched) {
      if (current?.key) frozen.set(corpus, current);
      else current?.db.close();
      if (full) evicted.push(corpus);
      corpus = request.corpus;
      current = frozen.get(corpus);
      frozen.delete(corpus);
      if (frozen.size >= HUB_SEARCH_INDEX_SLOTS) drop(frozen.keys().next().value!);
    } else if (full && request.mode === "reuse" && request.base === full) return "full";
    full = undefined;
    building = request.start;
    if (current && (!current.key || request.base !== current.key || (switched && request.mode === "build"))) {
      current.db.close();
      current = undefined;
    }
    const append = !!current && request.mode === "append";
    if (current) {
      if (request.mode === "build") releaseFrozen();
      current.cap(availableBytes(frozen));
      if (request.mode === "reuse") return "ready";
    } else current = create();
    current.key = undefined;
    current.begin(append);
    return append ? "append" : "build";
  }

  function execute(request: Request): Response {
    if ("start" in request) return start(request);
    if (!current) throw new Error("No active index");
    const index = current;
    if ("batch" in request) {
      index.add(request.batch, recover, frozen.size > 0);
      return "added";
    }
    checkDeadline(deadline);
    const result = index.rank(request, () => reserveHits(index, frozen, drop), recover);
    index.key = building;
    return result;
  }

  function run(request: Request): Reply {
    evicted = [];
    try {
      return { result: execute(request), evicted };
    } catch (error) {
      const code = sqliteCode(error);
      const exhausted = error instanceof IndexFull || ("start" in request && code === SQLITE_FULL && !frozen.size);
      close();
      if (exhausted) {
        if ("batch" in request) full = building;
        return { result: "full", evicted };
      }
      if (code === SQLITE_CORRUPT || code === SQLITE_NOTADB) return { result: "corrupt", evicted };
      throw error;
    }
  }
  return { run, close, forget };
}
