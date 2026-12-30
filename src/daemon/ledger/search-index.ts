import { Worker } from "node:worker_threads";
import {
  HUB_SEARCH_INDEX_IDLE_MS, HUB_SEARCH_QUEUE, HUB_SEARCH_READ_BATCH, HUB_SEARCH_READ_BYTES,
} from "../../shared/limits.ts";
import { fail, type LedgerContext } from "./context.ts";
import { restartScan, reuse, type Proof } from "./search-proof.ts";
import type { KeywordWindow, Reader } from "./search-cursor.ts";
import { ranker, type Reply, type Request, type Response } from "./search-rank.ts";
import { scanLiteral } from "./search-scan.ts";
import { sources, type Source } from "./search-sources.ts";

function channel(): Port & { close(): void; forget(session: number): void; readonly stopping?: Promise<number> } {
  const worker = new Worker(new URL("./search-thread.ts", import.meta.url), { execArgv: [] });
  const bases = new Map<string, Base>();
  let pending: ((res?: Reply) => void) | undefined;
  let stopping: Promise<number> | undefined;
  function close() {
    if (stopping) return;
    bases.clear();
    pending?.();
    stopping = worker.terminate();
  }
  worker.on("error", close).on("exit", close).on("message", (res: Reply) => pending?.(res));

  function forget(session: number) {
    const corpora: string[] = [];
    for (const [corpus, base] of bases) {
      if (base.session !== session) continue;
      bases.delete(corpus);
      corpora.push(corpus);
    }
    if (corpora.length) worker.postMessage({ forget: corpora });
  }

  function* send(request: Request) {
    let result: Response | undefined;
    if (!stopping) {
      yield new Promise<void>(resolve => {
        pending = res => {
          pending = undefined;
          if (res) {
            for (const key of res.evicted) bases.delete(key);
            result = res.result;
          }
          resolve();
        };
        worker.postMessage(request);
      });
    }
    if (stopping || !result) throw fail("conflict", "全文索引暂时不可用，请重试或用 --scope chat 浏览");
    return result;
  }
  return { send, close, forget, serial: 0, bases, get stopping() { return stopping; } };
}

interface Lane {
  port?: ReturnType<typeof channel>;
  session?: number;
  idle?: NodeJS.Timeout;
  busy?: boolean;
  queue: (() => void)[];
}

const lanes = new WeakMap<LedgerContext, Lane>();

export function clearIndex(ctx: LedgerContext, session?: number) {
  const lane = lanes.get(ctx);
  if (!lane) return;
  if (session !== undefined && session !== lane.session) return lane.port?.forget(session);
  clearTimeout(lane.idle);
  lane.port?.close();
  if (session === undefined) {
    lanes.delete(ctx);
    for (const release of lane.queue.splice(0)) release();
  }
}

type Base = { session: number; key: string; ceiling: number; worker: number; extendable: boolean; proof?: Proof };
type Port = { send(request: Request): Generator<void | Promise<void>, Response>; bases: Map<string, Base>; serial: number };

function plainTail(ctx: LedgerContext, reader: Reader, base: Base, ceiling: number) {
  return base.extendable && !ctx.db.get(
    `SELECT 1 FROM messages m WHERE id>? AND id<=? AND kind!='tool'
       AND (conversation_id=? OR worker_id IN (SELECT id FROM workers WHERE pm_conversation_id=?))
       AND NOT (sender IN ('user','agent') AND kind='text' AND
         (conversation_id!=? OR (meta IS NULL AND worker_id IS NULL))) LIMIT 1`,
    base.ceiling, ceiling, reader.conversation, reader.conversation, reader.conversation);
}

function* indexed(ctx: LedgerContext, reader: Reader, state: KeywordWindow, port: Port, deadline: number, proof?: Proof) {
  const { send, bases } = port;
  const { scope, worker, ceiling } = state;
  const corpus = JSON.stringify([reader, scope === "all" && !worker ? "chat" : scope]);
  const base = bases.get(corpus);
  const prior = base && base.worker === worker && base.ceiling <= ceiling &&
    (base.ceiling === ceiling || plainTail(ctx, reader, base, ceiling)) && reuse(ctx.db, proof, base.proof) ? base : undefined;
  const append = prior && prior.ceiling < ceiling ? prior : undefined;
  const key = prior && !append ? prior.key : String(++port.serial);
  const next = { session: reader.session, key, ceiling, worker, proof, extendable: prior?.extendable ?? !state.offset };
  bases.delete(corpus);
  function stopped(status: Response) {
    if (status === "full") bases.set(corpus, { ...next, extendable: false });
    return status;
  }
  const mode = append ? "append" : prior ? "reuse" : "build";
  const start = yield* send({ start: key, corpus, base: base?.key, deadline, mode });
  if (start !== "ready") {
    if (start !== "build" && start !== "append") return stopped(start);
    if (start === "build") next.extendable = !state.offset;
    let batch: Source[] = [];
    let bytes = 0;
    for (const doc of sources(ctx.db, reader, state, start === "append" ? append?.ceiling : undefined)) {
      if (!doc) {
        yield;
        continue;
      }
      // A backdated append can move an older answer whose anchor was inferred from time.
      if ("floating" in doc) next.extendable = false;
      const size = Buffer.byteLength(doc.text);
      if (batch.length && (batch.length >= HUB_SEARCH_READ_BATCH || bytes + size > HUB_SEARCH_READ_BYTES)) {
        const status = yield* send({ batch });
        if (status !== "added") return stopped(status);
        batch = [];
        bytes = 0;
      }
      batch.push(doc);
      bytes += size;
    }
    if (batch.length) {
      const status = yield* send({ batch });
      if (status !== "added") return stopped(status);
    }
  }
  const { keywords, limit, offset } = state;
  const result = yield* send({ keywords, limit, offset });
  if (typeof result !== "string") bases.set(corpus, next);
  return result;
}

function* fill(ctx: LedgerContext, reader: Reader, state: KeywordWindow, port: Port, deadline: number, proof?: Proof) {
  if (!state.literalOnly) {
    const result = yield* indexed(ctx, reader, state, port, deadline, proof);
    if (typeof result !== "string") return result;
    if (result === "corrupt") throw fail("conflict", "全文索引损坏，已丢弃，请重试");
    if (result !== "full") throw fail("conflict", "索引状态有变化，请重试");
    if (state.offset) throw fail("conflict", "索引容量不足，排序已变化，请重新运行原关键词查询");
    state.literalOnly = true;
    if (proof) restartScan(ctx.db, proof, state.ceiling);
  }
  return yield* scanLiteral(sources(ctx.db, reader, state), state);
}

export function* ranked(ctx: LedgerContext, reader: Reader, state: KeywordWindow, deadline: number, proof?: Proof) {
  if (!proof) {
    const local = ranker();
    try {
      return yield* fill(ctx, reader, state, { serial: 0, bases: new Map(), *send(request) {
        yield;
        return local.run(request).result;
      } }, deadline);
    } finally { local.close(); }
  }
  let lane = lanes.get(ctx);
  if (!lane) lanes.set(ctx, lane = { queue: [] });
  if (lane.queue.length >= HUB_SEARCH_QUEUE) throw fail("conflict", "查询较多，请稍后重试");
  if (lane.busy) {
    let wake!: () => void;
    let resumed = false;
    try {
      yield new Promise<void>(resolve => { wake = resolve; lane.queue.push(wake); });
      resumed = true;
    } finally {
      const i = lane.queue.indexOf(wake);
      if (i >= 0) lane.queue.splice(i, 1);
      else if (!resumed) release(lane);
    }
  }
  lane.busy = true;
  lane.session = reader.session;
  clearTimeout(lane.idle);
  let completed = false;
  try {
    if (lane.port?.stopping) {
      // A terminating thread can still own all of the page budget.
      yield lane.port.stopping.then(() => {});
      lane.port = undefined;
    }
    const port = lane.port ??= channel();
    lane.idle = setTimeout(port.close, Math.max(1, deadline - performance.now())).unref();
    const result = yield* fill(ctx, reader, state, port, deadline, proof);
    completed = true;
    return result;
  } finally {
    clearTimeout(lane.idle);
    lane.session = undefined;
    if (!completed) lane.port?.close();
    else if (lane.port && !lane.port.stopping) lane.idle = setTimeout(lane.port.close, HUB_SEARCH_INDEX_IDLE_MS).unref();
    release(lane);
  }
}

function release(lane: Lane) {
  const next = lane.queue.shift();
  lane.busy = !!next;
  next?.();
}
