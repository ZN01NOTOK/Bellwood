import { Worker } from "node:worker_threads";
import {
  HUB_REQUEST_TIMEOUT_MS, HUB_SEARCH_INDEX_IDLE_MS, HUB_SEARCH_QUEUE, HUB_SEARCH_READ_BATCH, HUB_SEARCH_READ_BYTES,
} from "../../shared/limits.ts";
import { fail, type LedgerContext } from "./context.ts";
import type { KeywordWindow, Reader } from "./search-cursor.ts";
import { ranker, type Request, type Response } from "./search-rank.ts";
import { scanLiteral } from "./search-scan.ts";
import { sources, type Source } from "./search-sources.ts";

function channel() {
  const worker = new Worker(new URL("./search-thread.ts", import.meta.url), { execArgv: [] });
  let pending: ((res?: Response) => void) | undefined;
  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    pending?.();
    void worker.terminate();
  }
  worker.on("error", close).on("exit", close).on("message", (res: Response) => pending?.(res));

  function* send(request: Request) {
    let result: Response | undefined;
    if (!closed) {
      yield new Promise<void>(resolve => {
        pending = res => {
          pending = undefined;
          result = res;
          resolve();
        };
        worker.postMessage(request);
      });
    }
    if (!result) throw fail("conflict", "全文索引暂时不可用，请重试或用 --scope chat 浏览");
    return result;
  }
  return { send, close, get closed() { return closed; } };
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
  if (!lane || (session !== undefined && session !== lane.session)) return;
  clearTimeout(lane.idle);
  lane.port?.close();
  if (session === undefined) {
    lanes.delete(ctx);
    for (const release of lane.queue.splice(0)) release();
  }
}

type Send = (request: Request) => Generator<void | Promise<void>, Response>;

function* indexed(ctx: LedgerContext, reader: Reader, state: KeywordWindow, key: string, send: Send) {
  const start = yield* send({ start: key, corpus: JSON.stringify([reader, state.scope]) });
  if (start !== "ready") {
    if (start !== "build") return start;
    let batch: Source[] = [];
    let bytes = 0;
    for (const doc of sources(ctx.db, reader, state)) {
      if (!doc) {
        yield;
        continue;
      }
      const size = Buffer.byteLength(doc.text);
      if (batch.length && (batch.length >= HUB_SEARCH_READ_BATCH || bytes + size > HUB_SEARCH_READ_BYTES)) {
        const status = yield* send({ batch });
        if (status !== "added") return status;
        batch = [];
        bytes = 0;
      }
      batch.push(doc);
      bytes += size;
    }
    const status = yield* send({ batch });
    if (status !== "added") return status;
  }
  const { keywords, limit, offset } = state;
  return yield* send({ keywords, limit, offset });
}

function* fill(ctx: LedgerContext, reader: Reader, state: KeywordWindow, key: string, send: Send) {
  if (!state.literalOnly) {
    const result = yield* indexed(ctx, reader, state, key, send);
    if (typeof result !== "string") return result;
    if (result === "corrupt") throw fail("conflict", "全文索引损坏，已丢弃，请重试");
    if (result !== "full") throw fail("conflict", "索引状态有变化，请重试");
    if (state.offset) throw fail("conflict", "索引容量不足，排序已变化，请重新运行原关键词查询");
    state.literalOnly = true;
  }
  return yield* scanLiteral(sources(ctx.db, reader, state), state);
}

export function* ranked(ctx: LedgerContext, reader: Reader, state: KeywordWindow, key: string, threaded: boolean) {
  if (!threaded) {
    const local = ranker();
    try {
      return yield* fill(ctx, reader, state, key, function* (request) {
        yield;
        return local.run(request);
      });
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
    if (!lane.port || lane.port.closed) lane.port = channel();
    const port = lane.port;
    lane.idle = setTimeout(port.close, HUB_REQUEST_TIMEOUT_MS).unref();
    const result = yield* fill(ctx, reader, state, key, port.send);
    completed = true;
    return result;
  } finally {
    clearTimeout(lane.idle);
    if (!completed) lane.port?.close();
    else if (lane.port) lane.idle = setTimeout(lane.port.close, HUB_SEARCH_INDEX_IDLE_MS).unref();
    release(lane);
  }
}

function release(lane: Lane) {
  const next = lane.queue.shift();
  lane.busy = !!next;
  next?.();
}
