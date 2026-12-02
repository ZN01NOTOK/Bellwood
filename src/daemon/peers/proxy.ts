// Hand-written instead of @fastify/http-proxy because upstreams are looked up per device over mesh agents. Only allowlisted headers pass both ways, and responses get a sandbox CSP so peer content cannot script the entry origin.
import type { Agent } from "node:http";
import { Readable } from "node:stream";
import { gunzipSync } from "node:zlib";
import type { FastifyReply, FastifyRequest } from "fastify";
import { WebSocket } from "ws";
import {
  DEVICE_OFFLINE_REASON,
  DEVICE_OFFLINE_WS_CLOSE_CODE,
  PEER_CLIENT_SCOPE_HEADER,
  PEER_LOOPBACK_BRIDGE_HEADER,
  REMOTE_OAUTH_BRIDGE_INSPECT_MAX_BYTES,
  TERMINAL_WS_BACKPRESSURE_MAX_BYTES,
  PEER_PROXY_HEADERS_TIMEOUT_MS,
  PEER_WS_CONNECT_TIMEOUT_MS,
  PEER_WS_PING_MS,
  WS_HEARTBEAT_TEXT,
  type ApiErrorBody,
} from "../../shared/index.ts";
import { MESH_HTTP_HOST, agentFetch } from "../mesh/agent-fetch.ts";
import { contentSecurityPolicyFor } from "../ui-server/file-stream.ts";
import { keepAlive } from "../ws-keepalive.ts";

const FORWARD_REQUEST_HEADERS = ["accept", "content-type", "range", "if-range", "if-none-match", "if-modified-since"];
const FORWARD_RESPONSE_HEADERS = ["content-type", "content-length", "content-disposition", "content-range", "accept-ranges", "cache-control", "etag", "last-modified"];

const sendableCode = (code: number, fallback: number) => (code === 1000 || (code >= 1001 && code <= 1014 && ![1004, 1005, 1006].includes(code)) || (code >= 3000 && code <= 4999) ? code : fallback);
const HEARTBEAT_FRAME = Buffer.from(WS_HEARTBEAT_TEXT);
const isHeartbeat = (data: Buffer, isBinary: boolean) => !isBinary && data.length === HEARTBEAT_FRAME.length && data.equals(HEARTBEAT_FRAME);
const reasonOf = (reason: Buffer) => reason.subarray(0, 123).toString("utf8");

export interface ProxyTarget {
  name: string;
  agent: Agent;
}

export function splitProxyUrl(rawUrl: string): { device: string; rest: string } | null {
  const match = /^\/d\/([^/?#]*)(\/[^#]*)?$/.exec(rawUrl);
  if (match === null || match[2] === undefined) return null;
  const rest = match[2];
  const path = rest.split("?", 1)[0]!;
  if (!path.startsWith("/api/")) return null;
  let normalized: string;
  try {
    normalized = new URL(rest, "http://x").pathname;
  } catch {
    return null;
  }
  if (normalized !== path || path.includes("\\")) return null;
  return { device: match[1]!, rest };
}

function offlineBody(name: string): ApiErrorBody {
  return { error: `连不上“${name}”`, code: "device_offline" };
}

export interface ProxyContext {
  clientScope?: string;
  loopbackBridge?: boolean;
  inspectRequestJson?: boolean;
  onResponse?: (status: number, responseBody: unknown, requestBody: unknown) => Promise<void> | void;
  pingMs?: number;
  heartbeatMs?: number;
}

const COMPRESSIBLE_CONTENT_TYPES = new Set([
  "application/json",
  "text/html",
  "text/plain",
  "text/css",
  "text/javascript",
  "application/javascript",
  "image/svg+xml",
]);

export function isCompressibleType(contentType: unknown): boolean {
  if (typeof contentType !== "string") return false;
  const essence = contentType.split(";", 1)[0]!.trim().toLowerCase();
  return COMPRESSIBLE_CONTENT_TYPES.has(essence) || essence.endsWith("+json");
}

export function acceptsGzip(header: string | string[] | undefined): boolean {
  if (header === undefined) return false;
  const raw = Array.isArray(header) ? header.join(",") : header;
  let wildcard: boolean | null = null;
  for (const item of raw.split(",")) {
    const [namePart, ...params] = item.split(";");
    const coding = namePart?.trim().toLowerCase() ?? "";
    if (coding !== "gzip" && coding !== "x-gzip" && coding !== "*") continue;
    let allowed = true;
    for (const param of params) {
      const eq = param.indexOf("=");
      if (eq !== -1 && param.slice(0, eq).trim().toLowerCase() === "q") {
        const q = Number(param.slice(eq + 1).trim());
        if (Number.isNaN(q) || q <= 0) allowed = false;
      }
    }
    if (coding === "gzip" || coding === "x-gzip") return allowed;
    wildcard = allowed;
  }
  return wildcard ?? false;
}

const isGzipBuffer = (buf: Buffer | null): boolean =>
  buf !== null && buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b;

async function* replayChunksAndRest(
  chunks: readonly Buffer[],
  rest: Readable,
  onProgress: () => void,
): AsyncGenerator<Buffer> {
  for (const chunk of chunks) yield chunk;
  for await (const chunk of rest) {
    onProgress();
    yield Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
  }
}

async function readRequestBodyForInspect(
  raw: Readable,
  maxBytes: number,
  contentType: string | undefined,
  contentEncoding: string | undefined,
  signal: AbortSignal,
  onProgress: () => void,
): Promise<{ body: Buffer | Readable; json: unknown }> {
  if (raw.readableEnded) return { body: Buffer.alloc(0), json: undefined };
  const chunks: Buffer[] = [];
  let total = 0;
  let overflowed = false;
  await new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      raw.off("data", onData);
      raw.off("end", onEnd);
      raw.off("error", onError);
      signal.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      cleanup();
      reject(signal.reason ?? new Error("aborted"));
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const onEnd = () => {
      cleanup();
      resolve();
    };
    const onData = (chunk: Buffer | string) => {
      onProgress();
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      chunks.push(buf);
      total += buf.byteLength;
      if (total > maxBytes) {
        overflowed = true;
        raw.pause();
        cleanup();
        resolve();
      }
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    raw.on("data", onData);
    raw.once("end", onEnd);
    raw.once("error", onError);
    signal.addEventListener("abort", onAbort, { once: true });
  });

  if (overflowed) {
    return { body: Readable.from(replayChunksAndRest(chunks, raw, onProgress)), json: undefined };
  }
  const buf = Buffer.concat(chunks);
  let json: unknown;
  const essence = (contentType ?? "").split(";", 1)[0]!.trim().toLowerCase();
  const encoded = contentEncoding !== undefined && contentEncoding.trim().toLowerCase() !== "identity";
  if (!encoded && (essence === "" || essence === "application/json" || essence.endsWith("+json"))) {
    try {
      json = JSON.parse(buf.toString("utf8"));
    } catch {
    }
  }
  return { body: buf, json };
}

export async function proxyHttp(req: FastifyRequest, reply: FastifyReply, target: ProxyTarget, rest: string, ctx: ProxyContext): Promise<FastifyReply> {
  const wantGzip = req.headers.range === undefined && acceptsGzip(req.headers["accept-encoding"]);
  const headers: Record<string, string> = {
    "accept-encoding": wantGzip ? "gzip" : "identity",
    ...(ctx.clientScope ? { [PEER_CLIENT_SCOPE_HEADER]: ctx.clientScope } : {}),
    ...(ctx.loopbackBridge ? { [PEER_LOOPBACK_BRIDGE_HEADER]: "1" } : {}),
  };
  for (const name of FORWARD_REQUEST_HEADERS) {
    const value = req.headers[name];
    if (typeof value === "string") headers[name] = value;
  }
  const length = req.headers["content-length"];
  const hasBody = req.method !== "GET" && req.method !== "HEAD" && ((length !== undefined && length !== "0") || req.headers["transfer-encoding"] !== undefined);
  if (hasBody && length !== undefined) headers["content-length"] = length;

  const parsedLength = length !== undefined ? Number(length) : Number.NaN;
  const shouldInspectRequest =
    ctx.inspectRequestJson === true &&
    hasBody &&
    !(Number.isFinite(parsedLength) && parsedLength > REMOTE_OAUTH_BRIDGE_INSPECT_MAX_BYTES);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PEER_PROXY_HEADERS_TIMEOUT_MS);
  const onBodyProgress = () => timer.refresh();
  if (hasBody && !shouldInspectRequest) req.raw.on("data", onBodyProgress);
  const onClientGone = () => {
    if (!reply.raw.writableFinished) controller.abort();
  };
  reply.raw.once("close", onClientGone);
  let requestJson: unknown;
  let res: Response;
  try {
    let forwardBody: Buffer | Readable | undefined = hasBody ? req.raw : undefined;
    if (shouldInspectRequest) {
      const inspected = await readRequestBodyForInspect(
        req.raw,
        REMOTE_OAUTH_BRIDGE_INSPECT_MAX_BYTES,
        typeof req.headers["content-type"] === "string" ? req.headers["content-type"] : undefined,
        typeof req.headers["content-encoding"] === "string" ? req.headers["content-encoding"] : undefined,
        controller.signal,
        onBodyProgress,
      );
      forwardBody = inspected.body;
      requestJson = inspected.json;
      if (Buffer.isBuffer(forwardBody) && headers["content-length"] === undefined) {
        headers["content-length"] = String(forwardBody.byteLength);
      }
    }
    res = await agentFetch(target.agent, rest, {
      method: req.method,
      headers,
      signal: controller.signal,
      ...(forwardBody !== undefined ? { body: forwardBody } : {}),
    });
  } catch {
    reply.raw.off("close", onClientGone);
    if (hasBody && !req.raw.complete) reply.header("connection", "close");
    return reply.code(502).send(offlineBody(target.name));
  } finally {
    clearTimeout(timer);
    req.raw.off("data", onBodyProgress);
  }

  // The peer answered before reading the body (413, 429), so close the connection to stop the browser uploading the rest.
  if (hasBody && !req.raw.complete) reply.header("connection", "close");

  reply.code(res.status);
  for (const name of FORWARD_RESPONSE_HEADERS) {
    const value = res.headers.get(name);
    if (value !== null) reply.header(name, value);
  }
  const type = (res.headers.get("content-type") ?? "").split(";", 1)[0]!.trim().toLowerCase();
  reply
    .header("content-security-policy", contentSecurityPolicyFor(type, new URL(rest, "http://peer").searchParams.get("inline") === "1"))
    .header("x-content-type-options", "nosniff");
  if (res.body === null) {
    reply.raw.off("close", onClientGone);
    if (ctx.onResponse !== undefined) {
      try {
        await ctx.onResponse(res.status, undefined, requestJson);
      } catch {
      }
    }
    return reply.send();
  }
  if (
    res.headers.get("content-encoding")?.trim().toLowerCase() === "gzip" ||
    (res.status !== 206 &&
      res.headers.get("accept-ranges") === null &&
      res.headers.get("content-range") === null &&
      isCompressibleType(type))
  ) {
    let buf: Buffer;
    try {
      buf = Buffer.from(await res.arrayBuffer());
    } catch {
      reply.raw.off("close", onClientGone);
      return reply.code(502).send(offlineBody(target.name));
    }
    reply.raw.off("close", onClientGone);
    if (ctx.onResponse !== undefined) {
      let parsed: unknown;
      if (type === "application/json" || type.endsWith("+json")) {
        try {
          const raw = isGzipBuffer(buf) ? gunzipSync(buf, { maxOutputLength: REMOTE_OAUTH_BRIDGE_INSPECT_MAX_BYTES }) : buf;
          if (raw.byteLength <= REMOTE_OAUTH_BRIDGE_INSPECT_MAX_BYTES) {
            parsed = JSON.parse(raw.toString("utf8"));
          }
        } catch {
        }
      }
      try {
        await ctx.onResponse(res.status, parsed, requestJson);
      } catch {
      }
    }
    if (isGzipBuffer(buf)) {
      reply.header("content-encoding", "gzip").header("vary", "Accept-Encoding").header("content-length", buf.length);
    } else {
      // Drop the upstream content-length so @fastify/compress can re-encode.
      reply.removeHeader("content-length");
    }
    return reply.send(buf);
  }
  if (ctx.onResponse !== undefined) {
    try {
      await ctx.onResponse(res.status, undefined, requestJson);
    } catch {
    }
  }
  req.headers["x-no-compression"] = "1";
  return reply.send(Readable.fromWeb(res.body as Parameters<typeof Readable.fromWeb>[0]));
}

export function proxyWebSocket(downstream: WebSocket, target: ProxyTarget, rest: string, ctx: ProxyContext): void {
  const terminal = rest.startsWith("/api/terminals/");
  keepAlive(downstream, ctx.heartbeatMs, !terminal);
  const closeDownstream = (code: number, reason: string) => {
    if (downstream.readyState === WebSocket.OPEN || downstream.readyState === WebSocket.CONNECTING) downstream.close(code, reason);
  };
  const upstream = new WebSocket(`ws://${MESH_HTTP_HOST}${rest}`, {
    agent: target.agent,
    handshakeTimeout: PEER_WS_CONNECT_TIMEOUT_MS,
    perMessageDeflate: false,
    followRedirects: false,
  });
  const pending: Array<{ data: Buffer; binary: boolean }> = [];
  let pendingBytes = 0;
  let heartbeat: NodeJS.Timeout | undefined;
  let alive = true;

  const stop = () => {
    if (heartbeat !== undefined) clearInterval(heartbeat);
    heartbeat = undefined;
  };

  downstream.on("message", (data: Buffer, isBinary: boolean) => {
    if (upstream.readyState === WebSocket.OPEN) {
      upstream.send(data, { binary: isBinary }, () => {
        if (terminal && downstream.isPaused && upstream.bufferedAmount < TERMINAL_WS_BACKPRESSURE_MAX_BYTES) downstream.resume();
      });
      if (terminal && upstream.bufferedAmount >= TERMINAL_WS_BACKPRESSURE_MAX_BYTES) downstream.pause();
    } else if (upstream.readyState === WebSocket.CONNECTING) {
      pendingBytes += Math.max(64, data.length);
      if (pendingBytes > TERMINAL_WS_BACKPRESSURE_MAX_BYTES) downstream.close(1009);
      else pending.push({ data, binary: isBinary });
    }
  });
  downstream.once("close", (code: number, reason: Buffer) => {
    stop();
    if (upstream.readyState === WebSocket.OPEN) {
      upstream.close(sendableCode(code, 1000), reasonOf(reason));
      setTimeout(() => upstream.terminate(), 2_000).unref();
    } else {
      upstream.terminate();
    }
  });

  upstream.once("open", () => {
    for (const m of pending.splice(0)) upstream.send(m.data, { binary: m.binary });
    heartbeat = setInterval(() => {
      if (!alive) {
        stop();
        upstream.terminate();
        closeDownstream(DEVICE_OFFLINE_WS_CLOSE_CODE, DEVICE_OFFLINE_REASON);
        return;
      }
      alive = false;
      upstream.ping();
    }, ctx.pingMs ?? PEER_WS_PING_MS);
  });
  upstream.on("pong", () => {
    alive = true;
  });
  upstream.on("message", (data: Buffer, isBinary: boolean) => {
    if (downstream.readyState !== WebSocket.OPEN || isHeartbeat(data, isBinary)) return;
    downstream.send(data, { binary: isBinary }, () => {
      if (terminal && upstream.isPaused && downstream.bufferedAmount < TERMINAL_WS_BACKPRESSURE_MAX_BYTES) upstream.resume();
    });
    if (terminal && downstream.bufferedAmount >= TERMINAL_WS_BACKPRESSURE_MAX_BYTES) upstream.pause();
  });
  let rejected = false;
  upstream.once("unexpected-response", (request) => {
    rejected = true;
    stop();
    closeDownstream(DEVICE_OFFLINE_WS_CLOSE_CODE, DEVICE_OFFLINE_REASON);
    request.destroy();
  });
  upstream.on("error", () => {
    stop();
    if (!rejected) closeDownstream(DEVICE_OFFLINE_WS_CLOSE_CODE, DEVICE_OFFLINE_REASON);
  });
  upstream.once("close", (code: number, reason: Buffer) => {
    stop();
    if (rejected) return;
    closeDownstream(code === 1006 ? DEVICE_OFFLINE_WS_CLOSE_CODE : sendableCode(code, 1000), code === 1006 ? DEVICE_OFFLINE_REASON : reasonOf(reason));
  });
}
