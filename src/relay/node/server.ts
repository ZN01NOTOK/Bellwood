import fastifyWebsocket from "@fastify/websocket";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import { LRUCache } from "lru-cache";
import { DatabaseSync } from "node:sqlite";
import type { RawData, WebSocket } from "ws";
import {
  RELAY_CHECKPOINT_PER_IP_PER_MINUTE,
  RELAY_CHANNEL_HIGH_WATER_BYTES,
  RELAY_CONCURRENT_SOCKETS_PER_IP,
  RELAY_IP_BLOCKED_MAX,
  RELAY_IP_LIMITER_MAX,
  RELAY_IP_LIMITER_PRUNE_MS,
  RELAY_MAX_CONTROL_FRAME_BYTES,
  RELAY_MAX_DATA_FRAME_BYTES,
  RELAY_RATE_WINDOW_MS,
  RELAY_REGISTER_PER_IP_PER_MINUTE,
  RELAY_SWEEP_MS,
  RELAY_UPGRADES_PER_IP_PER_MINUTE,
} from "../../shared/limits.ts";
import { isDeviceId } from "../../shared/api.ts";
import { parseAccountId, type AccountId } from "../../shared/mesh.ts";
import { accountIdOf, verifyGithubToken } from "../auth.ts";
import { createRelayAccountRoom, type RelayAccountRecord, type RelayAccountRoom, type RelayAccountStorage, type RelaySocket } from "../core.ts";
import { clientKeyOf, createIpRateLimiter } from "../guards.ts";
import { handleLeaseCheckpoint, parseLeaseCheckpointRoute, RELAY_CHECKPOINT_BODY_LIMIT } from "../lease-checkpoint.ts";
import { isRelayToken, parseRelayRegisterRequest, RELAY_PATHS, RELAY_PROTOCOL_VERSION, type RelayErrorCode, type RelayHealthResponse } from "../protocol.ts";

export interface NodeRelayOptions {
  port: number;
  host?: string;
  dbFile: string;
  publicOrigin?: string;
  buildSha?: string;
  trustProxy?: boolean;
  debugFrames?: boolean;
  onDataFrame?: (bytes: Uint8Array) => void;
  fetch?: typeof fetch;
  githubApiOrigin?: string;
  now?: () => number;
  log?: (line: string) => void;
}

export interface RunningNodeRelay {
  port: number;
  close(): Promise<void>;
}

const REGISTER_ERROR_STATUS: Record<RelayErrorCode, number> = {
  bad_frame: 400,
  unauthorized: 401,
  unknown_device: 404,
  not_active: 403,
  too_many_devices: 409,
  rate_limited: 429,
  quota_exceeded: 429,
  offline: 409,
  removed: 410,
};
const WS_CLOSE_POLICY = 1008;

function sqliteStorage(db: DatabaseSync, accountId: AccountId, isOpen: () => boolean): RelayAccountStorage {
  return {
    async load() {
      if (!isOpen()) return null;
      const row = db.prepare("SELECT record FROM accounts WHERE account_id = ?").get(accountId) as { record: string } | undefined;
      return row === undefined ? null : (JSON.parse(row.record) as RelayAccountRecord);
    },
    async save(record) {
      if (!isOpen()) return;
      db.prepare("INSERT INTO accounts (account_id, record) VALUES (?, ?) ON CONFLICT(account_id) DO UPDATE SET record = excluded.record").run(accountId, JSON.stringify(record));
    },
  };
}

const toBytes = (data: RawData): Uint8Array =>
  Array.isArray(data) ? Buffer.concat(data) : data instanceof ArrayBuffer ? new Uint8Array(data) : data;

function wrapControlSocket(socket: WebSocket): RelaySocket {
  return {
    send(data) {
      if (socket.readyState !== socket.OPEN) return;
      try {
        socket.send(data);
      } catch {}
    },
    close(code, reason) {
      try {
        socket.close(code, reason);
      } catch {
        socket.terminate();
      }
    },
  };
}

type RoomEntry = { room: RelayAccountRoom; sockets: Set<WebSocket> };

interface RelayContext {
  options: NodeRelayOptions;
  log: (line: string) => void;
  now: () => number;
  rooms: Map<AccountId, RoomEntry>;
  roomFor(accountId: AccountId): RoomEntry;
  track(accountId: AccountId, socket: WebSocket): RelayAccountRoom;
  allowRegister(ip: string): boolean;
  allowCheckpoint(ip: string): boolean;
  allowUpgrade(ip: string): boolean;
  trackIpSocket(ip: string, socket: WebSocket): void;
}

function createRelayContext(options: NodeRelayOptions, db: DatabaseSync, isOpen: () => boolean, relayOrigin: () => string): RelayContext {
  const log = options.log ?? (() => {});
  const now = options.now ?? Date.now;
  const rooms = new Map<AccountId, RoomEntry>();
  const limiterOptions = { windowMs: RELAY_RATE_WINDOW_MS, max: RELAY_IP_LIMITER_MAX, blockedMax: RELAY_IP_BLOCKED_MAX, pruneIntervalMs: RELAY_IP_LIMITER_PRUNE_MS };
  const registerLimiter = createIpRateLimiter({ ...limiterOptions, limit: RELAY_REGISTER_PER_IP_PER_MINUTE });
  const upgradeLimiter = createIpRateLimiter({ ...limiterOptions, limit: RELAY_UPGRADES_PER_IP_PER_MINUTE });
  const checkpointLimiter = createIpRateLimiter({ ...limiterOptions, limit: RELAY_CHECKPOINT_PER_IP_PER_MINUTE });
  const activeSocketsByIp = new LRUCache<string, number>({ max: RELAY_IP_LIMITER_MAX });

  const roomFor = (accountId: AccountId) => {
    let entry = rooms.get(accountId);
    if (entry === undefined) {
      entry = { room: createRelayAccountRoom({ accountId, relayOrigin: relayOrigin(), storage: sqliteStorage(db, accountId, isOpen), now }), sockets: new Set() };
      rooms.set(accountId, entry);
    }
    return entry;
  };
  return {
    options,
    log,
    now,
    rooms,
    roomFor,
    track(accountId, socket) {
      const entry = roomFor(accountId);
      entry.sockets.add(socket);
      socket.once("close", () => entry.sockets.delete(socket));
      return entry.room;
    },
    allowRegister: (ip) => registerLimiter.allow(clientKeyOf(ip), now()),
    allowCheckpoint: (ip) => checkpointLimiter.allow(clientKeyOf(ip), now()),
    allowUpgrade(ip) {
      if ((activeSocketsByIp.get(ip) ?? 0) >= RELAY_CONCURRENT_SOCKETS_PER_IP) return false;
      return upgradeLimiter.allow(clientKeyOf(ip), now());
    },
    trackIpSocket(ip, socket) {
      activeSocketsByIp.set(ip, (activeSocketsByIp.get(ip) ?? 0) + 1);
      socket.once("close", () => {
        const rest = (activeSocketsByIp.get(ip) ?? 1) - 1;
        if (rest <= 0) activeSocketsByIp.delete(ip);
        else activeSocketsByIp.set(ip, rest);
      });
    },
  };
}

const accountParam = (req: FastifyRequest) => parseAccountId((req.params as { account?: unknown }).account);

function registerCheckpointRoute(app: FastifyInstance, ctx: RelayContext): void {
  app.route({
    method: ["GET", "PUT"],
    url: "/v1/accounts/:account/leases/:name/checkpoint",
    bodyLimit: RELAY_CHECKPOINT_BODY_LIMIT,
    onRequest: async (req, reply) => {
      if (!ctx.allowCheckpoint(req.ip)) return reply.code(429).send({ error: "rate_limited" });
    },
    handler: async (req, reply) => {
      const url = new URL(req.url, "http://relay.local");
      const route = parseLeaseCheckpointRoute(url.pathname);
      if (route === null) return reply.code(404).send({ error: "not_found" });
      const room = ctx.rooms.get(route.accountId)?.room;
      if (room === undefined) return reply.code(401).send({ error: "unauthorized" });
      return reply.send(await handleLeaseCheckpoint(room, route.leaseName, url, req.method, async () => req.body));
    },
  });
}

function registerRegisterRoute(app: FastifyInstance, ctx: RelayContext): void {
  const { options, log } = ctx;
  app.post("/v1/register", async (req, reply) => {
    if (!ctx.allowRegister(req.ip)) return reply.code(429).send({ error: "rate_limited" });
    const request = parseRelayRegisterRequest(req.body);
    if (request === null) return reply.code(400).send({ error: "bad_frame" });
    let login;
    try {
      login = await verifyGithubToken(request.token, { ...(options.fetch ? { fetch: options.fetch } : {}), ...(options.githubApiOrigin ? { apiOrigin: options.githubApiOrigin } : {}) });
    } catch {
      return reply.code(502).send({ error: "github_unreachable" });
    }
    if (login === null) return reply.code(401).send({ error: "unauthorized" });
    const accountId = await accountIdOf(login);
    let result;
    try {
      result = await ctx.roomFor(accountId).room.register(login, request);
    } catch (error) {
      log(`登记出错（账号 ${accountId}）：${error instanceof Error ? error.message : String(error)}`);
      return reply.code(500).send({ error: "internal_error" });
    }
    if ("error" in result) return reply.code(REGISTER_ERROR_STATUS[result.error]).send({ error: result.error });
    log(`登记：账号 ${accountId} 设备 ${request.device.id}（${result.state}）`);
    return result;
  });
}

function registerControlRoute(app: FastifyInstance, ctx: RelayContext): void {
  const { log } = ctx;
  app.get(
    "/v1/accounts/:account/control",
    {
      websocket: true,
      preHandler: async (req, reply) => {
        if (!ctx.allowUpgrade(req.ip)) return reply.code(429).send({ error: "rate_limited" });
      },
    },
    (socket, req) => {
      const accountId = accountParam(req);
      if (accountId === null) return socket.close(WS_CLOSE_POLICY, "bad_frame");
      ctx.trackIpSocket(req.ip, socket);
      socket.on("error", () => {});
      const room = ctx.track(accountId, socket);
      const wrapped = wrapControlSocket(socket);
      const handle = room.openControl(wrapped);
      socket.on("message", (data, isBinary) => {
        if (isBinary) return wrapped.close(WS_CLOSE_POLICY, "bad_frame");
        const raw = toBytes(data);
        if (raw.byteLength > RELAY_MAX_CONTROL_FRAME_BYTES) return wrapped.close(WS_CLOSE_POLICY, "bad_frame");
        handle.receive(Buffer.from(raw).toString("utf8")).catch((error: unknown) => {
          log(`控制连接出错（账号 ${accountId}）：${error instanceof Error ? error.message : String(error)}`);
          wrapped.close(1011, "internal_error");
        });
      });
      socket.once("close", () => {
        handle.closed().catch((error: unknown) => {
          log(`控制连接关闭收尾出错（账号 ${accountId}）：${error instanceof Error ? error.message : String(error)}`);
        });
      });
    },
  );
}

function channelRelaySocket(socket: WebSocket, ends: Set<WebSocket>): RelaySocket {
  return {
    send: (data) => {
      socket.send(data);
      if (socket.bufferedAmount > RELAY_CHANNEL_HIGH_WATER_BYTES) {
        const others = [...ends].filter((s) => s !== socket);
        for (const other of others) other.pause();
        (socket as unknown as { _socket: NodeJS.EventEmitter })._socket.once("drain", () => {
          for (const other of others) other.resume();
        });
      }
    },
    close: (code, reason) => socket.close(code, reason),
  };
}

function registerChannelRoute(app: FastifyInstance, ctx: RelayContext): void {
  const { options, log } = ctx;
  const channelEnds = new Map<string, Set<WebSocket>>();
  app.get(
    "/v1/accounts/:account/channels/:channel",
    {
      websocket: true,
      preHandler: async (req, reply) => {
        if (!ctx.allowUpgrade(req.ip)) return reply.code(429).send({ error: "rate_limited" });
      },
    },
    (socket, req) => {
      const accountId = accountParam(req);
      const channel = String((req.params as { channel?: unknown }).channel ?? "");
      const query = req.query as { device?: unknown; session?: unknown };
      const device = typeof query.device === "string" ? query.device : "";
      const session = typeof query.session === "string" ? query.session : "";
      if (accountId === null || !isRelayToken(channel) || !isDeviceId(device) || !isRelayToken(session)) return socket.close(WS_CLOSE_POLICY, "bad_frame");
      ctx.trackIpSocket(req.ip, socket);
      socket.on("error", () => {});
      const room = ctx.track(accountId, socket);
      const ends = channelEnds.get(channel) ?? new Set<WebSocket>();
      const handle = room.openChannel({ channel, device, session }, channelRelaySocket(socket, ends));
      if ("error" in handle) return socket.close(WS_CLOSE_POLICY, handle.error);
      ends.add(socket);
      channelEnds.set(channel, ends);
      socket.on("message", (data, isBinary) => {
        if (!isBinary) return socket.close(WS_CLOSE_POLICY, "bad_frame");
        const bytes = toBytes(data);
        if (options.debugFrames) {
          const head = Buffer.from(bytes.subarray(0, 8)).toString("hex").match(/.{1,2}/g)?.join(" ") ?? "";
          log(`数据帧 ${bytes.byteLength}B 头8B: ${head}`);
        }
        options.onDataFrame?.(bytes);
        handle.receive(bytes);
      });
      socket.once("close", () => {
        ends.delete(socket);
        if (ends.size === 0) channelEnds.delete(channel);
        handle.closed();
      });
    },
  );
}

export async function startNodeRelay(options: NodeRelayOptions): Promise<RunningNodeRelay> {
  const db = new DatabaseSync(options.dbFile);
  let open = true;
  db.exec("CREATE TABLE IF NOT EXISTS accounts (account_id TEXT PRIMARY KEY, record TEXT NOT NULL)");
  let relayOrigin = options.publicOrigin === undefined ? "" : new URL(options.publicOrigin).origin;
  const ctx = createRelayContext(options, db, () => open, () => relayOrigin);
  const { log, rooms } = ctx;

  // close() drops open HTTP/1.1 keep-alive connections instead of waiting up to Fastify's 72s keepAliveTimeout.
  const app = Fastify({ logger: false, trustProxy: options.trustProxy ?? false, bodyLimit: 64 * 1024, forceCloseConnections: true });
  await app.register(fastifyWebsocket, { options: { maxPayload: RELAY_MAX_DATA_FRAME_BYTES, perMessageDeflate: false } });
  app.get(RELAY_PATHS.health, async (_req, reply): Promise<RelayHealthResponse> => {
    reply.header("cache-control", "no-store");
    return {
      ok: true,
      service: "bellwood-relay",
      protocolVersion: RELAY_PROTOCOL_VERSION,
      buildSha: options.buildSha?.trim() || null,
      versionId: null,
      deployedAt: null,
    };
  });
  registerRegisterRoute(app, ctx);
  registerControlRoute(app, ctx);
  registerChannelRoute(app, ctx);
  registerCheckpointRoute(app, ctx);

  const sweeper = setInterval(() => {
    for (const [accountId, entry] of rooms) {
      entry.room.sweep().catch((error: unknown) => {
        log(`清理出错（账号 ${accountId}）：${error instanceof Error ? error.message : String(error)}`);
      });
      if (entry.sockets.size === 0) rooms.delete(accountId);
    }
  }, RELAY_SWEEP_MS);
  sweeper.unref();

  await app.listen({ port: options.port, host: options.host ?? "127.0.0.1" });
  const address = app.server.address();
  const port = address !== null && typeof address === "object" ? address.port : options.port;
  if (relayOrigin === "") relayOrigin = `http://${options.host ?? "127.0.0.1"}:${port}`;
  log(`中继在听 ${options.host ?? "127.0.0.1"}:${port}，对外地址 ${relayOrigin}`);

  return {
    port,
    async close() {
      if (!open) return;
      open = false;
      clearInterval(sweeper);
      for (const entry of rooms.values()) for (const socket of entry.sockets) socket.terminate();
      await app.close();
      db.close();
    },
  };
}
