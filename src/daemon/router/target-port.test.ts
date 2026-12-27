import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { Agent, createServer, type IncomingHttpHeaders, type ServerResponse } from "node:http";
import { connect as netConnect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DeviceInfo } from "../../shared/index.ts";
import {
  MAX_PATH_BYTES,
  MAX_TASK_BYTES,
  ROUTER_ATTACHMENT_ID_MAX_CHARS,
  ROUTER_OP_CLIENT_ID_MAX_CHARS,
  ROUTER_PEER_DIGEST_MAX_BYTES,
  ROUTER_PEER_DIGEST_TTL_MS,
  ROUTER_PEER_OFFLINE_BACKOFF_MS,
} from "../../shared/index.ts";
import { createResolveFolder } from "../ledger/files.ts";
import { createLedger, type SqliteLedger } from "../ledger/index.ts";
import type { ProxyTarget } from "../peers/proxy.ts";
import { openDatabase, type Db } from "../store/db.ts";
import { migrate } from "../store/migrate.ts";
import { saveUpload } from "../uploads.ts";
import {
  RouterTargetError,
  createLocalTargetPort,
  createRouterTargetRegistry,
} from "./target-port.ts";

interface FakeRequest {
  url: string;
  method: string;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

type DialCallback = (error: Error | null, socket: Socket) => void;

/** A fake remote device: a local HTTP server plus an http.Agent dialing it, handed over as a ProxyTarget like dialer.agentFor; `online: false` fails every dial and `holdDials` parks dials until `dials.release()`. */
async function fakePeer(handler: (req: FakeRequest, res: ServerResponse) => void) {
  const state = { online: true, holdDials: false };
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => handler({ url: req.url ?? "", method: req.method ?? "GET", headers: req.headers, body: Buffer.concat(chunks) }, res));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const heldDials: DialCallback[] = [];
  let markHeld = () => {};
  const dials = {
    completed: 0,
    /** Resolves once the first dial waits on the gate. */
    held: new Promise<void>((resolve) => (markHeld = resolve)),
    release: () => {
      for (const callback of heldDials.splice(0)) {
        dials.completed += 1;
        callback(null, netConnect(port, "127.0.0.1"));
      }
    },
  };
  class FakeAgent extends Agent {
    override createConnection(_options: unknown, callback?: DialCallback): Socket {
      if (!state.online) {
        setImmediate(() => callback?.(new Error("connect ECONNREFUSED"), undefined as unknown as Socket));
        return undefined as unknown as Socket;
      }
      if (state.holdDials && callback !== undefined) {
        heldDials.push(callback);
        markHeld();
        return undefined as unknown as Socket;
      }
      dials.completed += 1;
      return netConnect(port, "127.0.0.1");
    }
  }
  const agent = new FakeAgent();
  closers.push(
    () =>
      new Promise<void>((resolve) => {
        for (const callback of heldDials.splice(0)) callback(new Error("test finished"), undefined as unknown as Socket);
        agent.destroy();
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  return { agent, state, dials };
}

let root: string;
let db: Db;
let ledger: SqliteLedger;
let uploadsDir: string;
let now: number;
let linPmId: number;
let alphaProjectId: number;

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "agent-hub-target-port-")));
  const dataHome = join(root, ".agent-hub");
  uploadsDir = join(dataHome, "uploads");
  mkdirSync(uploadsDir, { recursive: true, mode: 0o700 });
  now = 50_000;

  db = openDatabase(join(root, "hub.sqlite"));
  migrate(db);
  ledger = createLedger(db, {
    osSandboxed: () => true,
    now: () => now,
    pmHomeRoot: join(dataHome, "pm-home"),
    dataHome,
    worktreesDir: join(dataHome, "worktrees"),
    uploadsDir,
    resolveFolder: createResolveFolder({ dataHome, userHome: root }),
  });

  const folderA = join(root, "work", "alpha");
  mkdirSync(folderA, { recursive: true });
  const created = ledger.createPm({
    name: "小林",
    persona: "负责后端",
    folder: folderA,
  });
  linPmId = created.pm.id;
  alphaProjectId = created.project!.id;
});

afterEach(() => {
  ledger.close();
  db.close();
  rmSync(root, { recursive: true, force: true });
});

describe("RouterTargetPort：本机账本与跨设备隧道代理统一端口", () => {
  it("LocalTargetPort 原样转发文本与已上传附件引用（支持按 pmId 或 projectId 寻址、clientId 幂等），并支持启动/操作 Worker 与建项目", async () => {
    const att = await saveUpload(uploadsDir, "error-log.txt", Buffer.from("stack trace line 1\n"));
    const localPort = createLocalTargetPort({
      deviceId: "00000000-0000-4000-8000-000000000001",
      deviceName: () => "MacBook",
      ledger,
      uploadsDir,
      probeWorkspace: async () => ({ kind: "ok", isRepoWithCommit: false, hasUncommittedChanges: false }),
    });

    const digestRes = await localPort.getDigest();
    expect(digestRes.online).toBe(true);
    expect(digestRes.digest?.pms).toHaveLength(1);

    // 1. 原样转发文本 + 附件（零改写）
    const rawText = "请紧急看下第 42 行报错：\n```ts\nthrow new Error('boom')\n```";
    const delivered = await localPort.executeOp({
      kind: "pm.forward",
      clientId: "fwd-local-1",
      projectId: alphaProjectId,
      text: rawText,
      attachmentIds: [att.id],
    });
    expect(delivered.kind).toBe("pm.forward");
    if (delivered.kind === "pm.forward") {
      expect(delivered.pmId).toBe(linPmId);
      const msg = ledger.getMessage(delivered.messageId)!;
      expect(msg.text).toBe(rawText);
      expect(msg.meta).toMatchObject({
        attachments: [{ id: att.id, name: "error-log.txt", path: att.path }],
      });

      // 相同 clientId 幂等：返回同一 messageId
      const dup = await localPort.executeOp({
        kind: "pm.forward",
        clientId: "fwd-local-1",
        pmId: linPmId,
        text: rawText,
        attachmentIds: [att.id],
      });
      expect(dup).toEqual(delivered);
    }

    // 2. 直接启动 Worker 并记录 router_worker_origins
    const cmd = ledger.createRouterCommand({
      clientId: "origin-cmd-1",
      inputText: "直接派只读 Worker 查慢 SQL",
      vendor: "claude",
      status: "planning",
    }).command;

    const started = await localPort.executeOp({
      kind: "worker.start",
      clientId: "ws-local-1",
      projectId: alphaProjectId,
      title: "排查慢 SQL",
      task: "检查索引缺失情况",
      attachmentIds: [att.id],
      readonly: true,
      noWorktree: true,
      sourceCommandId: cmd.id,
    });
    expect(started.kind).toBe("worker.start");
    if (started.kind === "worker.start") {
      expect(started.readonly).toBe(true);
      const originRow = db.get<{ worker_id: number; source_id: number }>(
        "SELECT worker_id, source_id FROM router_worker_origins WHERE worker_id = ?",
        started.workerId,
      );
      expect(originRow).toEqual({ worker_id: started.workerId, source_id: cmd.id });

      const listed = await localPort.executeOp({ kind: "worker.list", projectId: alphaProjectId });
      expect(listed.kind).toBe("worker.list");
      if (listed.kind === "worker.list") {
        expect(listed.workers.some((w) => w.id === started.workerId)).toBe(true);
      }

      const ended = await localPort.executeOp({ kind: "worker.end", workerId: started.workerId });
      expect(ended.kind).toBe("worker.end");
    }

    // 3. 新建项目与 PM
    const newFolder = join(root, "work", "gamma");
    mkdirSync(newFolder, { recursive: true });
    const createdProj = await localPort.executeOp({
      kind: "project.create",
      clientId: "proj-local-1",
      folder: newFolder,
      name: "网关服务",
      pmName: "阿凯",
    });
    expect(createdProj).toMatchObject({
      kind: "project.create",
      pmName: "阿凯",
      projectName: "网关服务",
    });
  });

  it("LocalTargetPort 幂等：同一 clientId 的并发 worker.start 只起一个 Worker；同 clientId 换了目标不误命中旧结果", async () => {
    let releaseProbe!: () => void;
    const probeGate = new Promise<void>((resolve) => {
      releaseProbe = resolve;
    });
    let probes = 0;
    const localPort = createLocalTargetPort({
      deviceId: "00000000-0000-4000-8000-000000000001",
      deviceName: "MacBook",
      ledger,
      uploadsDir,
      probeWorkspace: async () => {
        probes++;
        await probeGate;
        return { kind: "ok", isRepoWithCommit: false, hasUncommittedChanges: false };
      },
    });
    const op = {
      kind: "worker.start" as const,
      clientId: "dup-ws",
      projectId: alphaProjectId,
      title: "并发重复调用",
      task: "只应启动一次",
    };
    // 第一次还卡在 probeWorkspace（异步间隙）时第二次到达：网络重试 / 模型重复调用
    const first = localPort.executeOp(op);
    const second = localPort.executeOp({ ...op });
    releaseProbe();
    const [a, b] = await Promise.all([first, second]);
    expect(probes).toBe(1);
    expect(a.kind === "worker.start" && b.kind === "worker.start" && a.workerId === b.workerId).toBe(true);
    expect(db.all("SELECT id FROM workers WHERE title = ?", "并发重复调用")).toHaveLength(1);

    // 同一 clientId 但标题不同：是另一个操作，不能拿旧结果冒充
    const other = await localPort.executeOp({ ...op, title: "另一件事" });
    expect(other.kind === "worker.start" && a.kind === "worker.start" && other.workerId !== a.workerId).toBe(true);

    // 失败不记忆：项目不存在报错后，修正参数重试照常执行
    await expect(localPort.executeOp({ ...op, clientId: "dup-ws-missing", projectId: 99_999 })).rejects.toBeInstanceOf(RouterTargetError);
  });

  it("target-ops 载荷严格校验：未知字段、超长正文、超长附件编号、非法厂商一律拒", async () => {
    const localPort = createLocalTargetPort({
      deviceId: "00000000-0000-4000-8000-000000000001",
      deviceName: "MacBook",
      ledger,
      uploadsDir,
    });
    const base = { kind: "pm.forward" as const, clientId: "v-1", pmId: linPmId, text: "hi" };
    const bad: unknown[] = [
      { ...base, extra: "x" },
      { ...base, text: "字".repeat(MAX_TASK_BYTES) },
      { ...base, attachmentIds: ["a".repeat(ROUTER_ATTACHMENT_ID_MAX_CHARS + 1)] },
      { ...base, clientId: "c".repeat(ROUTER_OP_CLIENT_ID_MAX_CHARS + 1) },
      { kind: "worker.start", clientId: "v-2", projectId: alphaProjectId, title: "t", task: "x", vendor: "not-a-vendor" },
      { kind: "project.create", clientId: "v-3", folder: "/tmp/a\0b" },
      { kind: "project.create", clientId: "v-4", folder: `/${"p".repeat(MAX_PATH_BYTES)}` },
    ];
    for (const op of bad) {
      await expect(localPort.executeOp(op as never)).rejects.toMatchObject({ code: "invalid" });
    }
    expect(db.all("SELECT id FROM messages WHERE sender = 'user'")).toHaveLength(0);
  });

  it("PeerTargetPort 遵守缓存 4 条军规：Digest 10s 缓存与移除即刻失效、离线 5s 短暂退避、跨机流式上传附件后原样投递、超时/离线返回结构化中文错误", async () => {
    const selfId = "00000000-0000-4000-8000-000000000001";
    const remoteId = "00000000-0000-4000-8000-000000000002";
    let peerHang = false;
    let pairedDevices: DeviceInfo[] = [
      { id: selfId, name: "MacBook", platform: "darwin", self: true, online: true, link: "local", fingerprint: null },
      { id: remoteId, name: "Linux 工作站", platform: "linux", self: false, online: true, link: "relay", fingerprint: null },
    ];

    let digestFetchCount = 0;
    let markHangOpReceived = () => {};
    const hangOpReceived = new Promise<void>((resolve) => (markHangOpReceived = resolve));
    const uploadedFiles: Array<{ name: string; body: string; headers: IncomingHttpHeaders }> = [];
    const targetOpsReceived: unknown[] = [];

    const json = (res: ServerResponse, status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const peer = await fakePeer((req, res) => {
      if (peerHang) {
        markHangOpReceived();
        return;
      }
      const url = req.url;
      if (url.endsWith("/api/router/digest")) {
        digestFetchCount += 1;
        return json(
          res,
          200,
          {
            generatedAt: now,
            pms: [
              {
                pmId: 7,
                name: "远端小林",
                vendor: "claude",
                model: null,
                conversationId: 70,
                activity: "idle",
                project: { id: 3, name: "推理引擎", description: null, mainFolder: "/srv/infer", otherFolders: [] },
                activeWorkers: [],
                activeWorkerTotal: 0,
                pendingDecisionCount: 0,
                recentBrief: null,
                lastActiveAt: now,
              },
            ],
          },
        );
      }
      if (url.includes("/api/uploads")) {
        const parsedUrl = new URL(url, "http://peer");
        uploadedFiles.push({ name: parsedUrl.searchParams.get("name") ?? "", body: req.body.toString("utf8"), headers: req.headers });
        return json(res, 201, {
          attachment: {
            id: "aaaa1111bbbb2222",
            name: parsedUrl.searchParams.get("name") ?? "file",
            path: "/remote/uploads/aaaa1111bbbb2222/spec.md",
            size: req.body.length,
            mime: "application/octet-stream",
          },
        });
      }
      if (url.endsWith("/api/router/target-ops")) {
        targetOpsReceived.push(JSON.parse(req.body.toString("utf8") || "{}"));
        return json(res, 200, {
          result: {
            kind: "pm.forward",
            pmId: 7,
            pmName: "远端小林",
            projectId: 3,
            projectName: "推理引擎",
            conversationId: 70,
            messageId: 888,
          },
        });
      }
      res.writeHead(404).end("not found");
    });
    const remoteTargets = new Map<string, ProxyTarget>([[remoteId, { name: "Linux 工作站", agent: peer.agent }]]);

    const localPort = createLocalTargetPort({
      deviceId: selfId,
      deviceName: () => "MacBook",
      ledger,
      uploadsDir,
    });

    const dispatchTimeoutMs = 5_000;
    const registry = createRouterTargetRegistry({
      localPort,
      peers: {
        selfId,
        list: () => pairedDevices,
        target: (id) => remoteTargets.get(id) ?? null,
      },
      uploadsDir,
      now: () => now,
      peerDigestTimeoutMs: 5_000,
      peerDispatchTimeoutMs: dispatchTimeoutMs,
    });

    // 1. 远端 Digest 10s 缓存命中
    const rPort = registry.portFor(remoteId)!;
    const d1 = await rPort.getDigest();
    expect(d1.online).toBe(true);
    expect(digestFetchCount).toBe(1);

    now += 2_000;
    const d2 = await rPort.getDigest();
    expect(d2.digest).toBe(d1.digest);
    expect(digestFetchCount).toBe(1);

    // 超过 10s TTL 重新拉取
    now += ROUTER_PEER_DIGEST_TTL_MS + 1;
    await rPort.getDigest();
    expect(digestFetchCount).toBe(2);

    // 2. 跨机上传附件并原样投递给远端 PM
    const localAtt = await saveUpload(uploadsDir, "spec.md", Buffer.from("# 设计原稿\n零改写直达"));
    const fwdRes = await rPort.executeOp({
      kind: "pm.forward",
      clientId: "remote-fwd-1",
      pmId: 7,
      text: "请照这份附件实现",
      attachmentIds: [localAtt.id],
    });
    expect(fwdRes).toMatchObject({ kind: "pm.forward", pmId: 7, messageId: 888 });
    expect(uploadedFiles).toHaveLength(1);
    expect(uploadedFiles[0]).toMatchObject({
      name: "spec.md",
      body: "# 设计原稿\n零改写直达",
    });
    // 对方按组网的 TLS 证书认人，请求里不带任何令牌
    expect(uploadedFiles[0]!.headers.authorization).toBeUndefined();
    expect(targetOpsReceived[0]).toMatchObject({
      kind: "pm.forward",
      pmId: 7,
      text: "请照这份附件实现",
      attachmentIds: ["aaaa1111bbbb2222"],
    });

    // 3. 远端离线：5s 短暂负向退避（不当正常结果缓存几分钟），且 executeOp 返回人话中文错误
    now += ROUTER_PEER_DIGEST_TTL_MS + 100;
    peer.state.online = false;
    const offDigest = await rPort.getDigest();
    expect(offDigest.online).toBe(false);
    expect(offDigest.error).toContain("Linux 工作站");
    const countAfterFail = digestFetchCount;

    // 2 秒内命中负向退避，不风暴重试
    now += 2_000;
    await rPort.getDigest();
    expect(digestFetchCount).toBe(countAfterFail);

    // 超过 5 秒退避后恢复在线，立刻拉取成功！
    now += ROUTER_PEER_OFFLINE_BACKOFF_MS + 100;
    peer.state.online = true;
    const recoveredDigest = await rPort.getDigest();
    expect(recoveredDigest.online).toBe(true);

    // 4. executeOp 离线与超时的人话结构化错误
    peer.state.online = false;
    await expect(
      rPort.executeOp({ kind: "pm.forward", clientId: "off-1", pmId: 7, text: "hi" }),
    ).rejects.toMatchObject({
      name: "RouterTargetError",
      code: "device_offline",
      message: expect.stringContaining("Linux 工作站"),
    });

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      peer.state.online = true;
      peerHang = true;
      const hangPromise = rPort.executeOp({ kind: "pm.forward", clientId: "hang-1", pmId: 7, text: "hi" });
      const hangExpectation = expect(hangPromise).rejects.toMatchObject({
        name: "RouterTargetError",
        code: "device_timeout",
        message: expect.stringContaining("超时"),
      });
      await hangOpReceived;
      vi.advanceTimersByTime(dispatchTimeoutMs);
      await hangExpectation;
    } finally {
      peerHang = false;
      vi.useRealTimers();
    }

    // 5. 设备移出账号（不在信任表里）时缓存立即失效
    pairedDevices = [{ id: selfId, name: "MacBook", platform: "darwin", self: true, online: true, link: "local", fingerprint: null }];
    expect(registry.portFor(remoteId)).toBeNull();
  });
});

describe("PeerTargetPort digest over a cold mesh link", () => {
  const selfId = "00000000-0000-4000-8000-000000000001";
  const remoteId = "00000000-0000-4000-8000-000000000002";
  const digestTimeoutMs = 100;
  const dialTimeoutMs = 2_000;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  async function coldPeerRegistry(presenceOnline: boolean, options: { stallDigest?: boolean } = {}) {
    let markDigestRequested = () => {};
    const digestRequested = new Promise<void>((resolve) => (markDigestRequested = resolve));
    const peer = await fakePeer((req, res) => {
      if (req.url.endsWith("/api/router/digest")) {
        markDigestRequested();
        if (options.stallDigest) return;
        res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({ generatedAt: now, pms: [{ pmId: 7, name: "远端小林", activity: "idle", pendingDecisionCount: 1 }] }),
        );
        return;
      }
      res.writeHead(404).end("not found");
    });
    peer.state.holdDials = true;
    const registry = createRouterTargetRegistry({
      localPort: createLocalTargetPort({ deviceId: selfId, deviceName: () => "MacBook", ledger, uploadsDir }),
      peers: {
        selfId,
        list: () => [
          { id: selfId, name: "MacBook", platform: "darwin", self: true, online: true, link: "local", fingerprint: null },
          { id: remoteId, name: "Linux 工作站", platform: "linux", self: false, online: presenceOnline, link: presenceOnline ? "relay" : null, fingerprint: null },
        ],
        target: () => ({ name: "Linux 工作站", agent: peer.agent }),
      },
      uploadsDir,
      now: () => now,
      peerDigestTimeoutMs: digestTimeoutMs,
      peerDialTimeoutMs: dialTimeoutMs,
    });
    return { port: registry.portFor(remoteId)!, peer, digestRequested };
  }

  it("keeps a present device online when its relay dial outlasts the digest timeout", async () => {
    const { port, peer } = await coldPeerRegistry(true);
    const pending = port.getDigest();
    await peer.dials.held;
    vi.advanceTimersByTime(digestTimeoutMs * 2);
    peer.dials.release();
    expect(await pending).toMatchObject({ online: true, digest: { pms: [{ pmId: 7, pendingDecisionCount: 1 }] } });
  });

  it("gives up on a device the relay reports offline while its dial is still pending", async () => {
    const { port, peer } = await coldPeerRegistry(false);
    const pending = port.getDigest();
    await peer.dials.held;
    vi.advanceTimersByTime(digestTimeoutMs);
    const result = await pending;
    expect(result.online).toBe(false);
    expect(result.error).toContain("超时");
    expect(peer.dials.completed).toBe(0);
  });

  it("times out a present device whose digest stalls after a slow dial within the digest timeout", async () => {
    const { port, peer, digestRequested } = await coldPeerRegistry(true, { stallDigest: true });
    const pending = port.getDigest();
    await peer.dials.held;
    vi.advanceTimersByTime(digestTimeoutMs * 2);
    peer.dials.release();
    await digestRequested;
    vi.advanceTimersByTime(digestTimeoutMs);
    const result = await pending;
    expect(result.online).toBe(false);
    expect(result.error).toContain("超时");
  });
});

describe("project.show（docs/router-project-catalog-design.md）", () => {
  const selfId = "00000000-0000-4000-8000-000000000001";
  const remoteId = "00000000-0000-4000-8000-000000000002";
  const catalog = { oneLiner: "后端", aliases: ["alpha"], focus: "重构", modules: [], decisions: [], openItems: [] };
  const detail = { projectId: 3, projectName: "推理引擎", description: null, catalog, refreshedAt: 1 };

  /** 一台远端设备：digest 计数，target-ops 按 respond 回。 */
  async function remoteRegistry(respond: (body: unknown) => Response) {
    const counts = { digest: 0 };
    const peer = await fakePeer((req, res) => {
      if (req.url.endsWith("/api/router/digest")) {
        counts.digest++;
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ generatedAt: now, pms: [] }));
        return;
      }
      if (req.url.endsWith("/api/router/target-ops")) {
        const response = respond(JSON.parse(req.body.toString("utf8") || "{}"));
        void response.text().then((text) => res.writeHead(response.status, { "content-type": "application/json" }).end(text));
        return;
      }
      res.writeHead(404).end("not found");
    });
    const registry = createRouterTargetRegistry({
      localPort: createLocalTargetPort({ deviceId: selfId, deviceName: () => "MacBook", ledger, uploadsDir }),
      peers: {
        selfId,
        list: () => [
          { id: selfId, name: "MacBook", platform: "darwin", self: true, online: true, link: "local", fingerprint: null },
          { id: remoteId, name: "Linux 工作站", platform: "linux", self: false, online: true, link: "lan", fingerprint: null },
        ],
        target: () => ({ name: "Linux 工作站", agent: peer.agent }),
      },
      uploadsDir,
      now: () => now,
    });
    return { port: registry.portFor(remoteId)!, counts };
  }

  it("本机端口返回这个项目的完整档案，没有档案时返回 detail: null", async () => {
    const port = createLocalTargetPort({ deviceId: selfId, deviceName: () => "MacBook", ledger, uploadsDir });
    expect(await port.executeOp({ kind: "project.show", projectId: alphaProjectId })).toEqual({ kind: "project.show", projectId: alphaProjectId, detail: null });
    const job = ledger.projectCatalog.claimCatalog(now)!;
    ledger.projectCatalog.catalogWritten(job, catalog, null);
    expect(await port.executeOp({ kind: "project.show", projectId: alphaProjectId })).toMatchObject({
      kind: "project.show",
      detail: { projectId: alphaProjectId, catalog, refreshedAt: now },
    });
    expect(await port.executeOp({ kind: "project.show", projectId: 9_999 })).toMatchObject({ detail: null });
  });

  it("远端端口经配对通道取对方设备的档案，不让对方名片缓存失效", async () => {
    const received: unknown[] = [];
    const { port, counts } = await remoteRegistry((body) => {
      received.push(body);
      return new Response(JSON.stringify({ result: { kind: "project.show", projectId: 3, detail } }), { status: 200 });
    });
    await port.getDigest();
    expect(await port.executeOp({ kind: "project.show", projectId: 3 })).toEqual({ kind: "project.show", projectId: 3, detail });
    expect(received).toEqual([{ kind: "project.show", projectId: 3 }]);
    await port.getDigest();
    expect(counts.digest).toBe(1);
  });

  it("对方设备版本旧、不认识 project.show 时报 invalid 并说明对方版本不支持", async () => {
    const { port } = await remoteRegistry(() => new Response(JSON.stringify({ code: "invalid", error: "参数不对：kind" }), { status: 400 }));
    await expect(port.executeOp({ kind: "project.show", projectId: 3 })).rejects.toMatchObject({
      name: "RouterTargetError",
      code: "invalid",
      message: expect.stringContaining("版本旧"),
    });
  });
});

describe("PeerTargetPort runtime digest validation and response byte cap", () => {
  const selfId = "00000000-0000-4000-8000-000000000001";
  const remoteId = "00000000-0000-4000-8000-000000000002";

  it("rejects malformed remote digests without caching kind ok, backs off for offlineBackoffMs, and recovers once valid", async () => {
    let mode: "bad-pms" | "bad-workers" | "oversized" | "valid" = "bad-pms";
    let requests = 0;
    const peer = await fakePeer((req, res) => {
      if (!req.url.endsWith("/api/router/digest")) {
        res.writeHead(404).end("not found");
        return;
      }
      requests += 1;
      res.writeHead(200, { "content-type": "application/json" });
      if (mode === "bad-pms") {
        res.end(JSON.stringify({ generatedAt: now, pms: "not-an-array" }));
      } else if (mode === "bad-workers") {
        res.end(
          JSON.stringify({
            generatedAt: now,
            pms: [{ pmId: 7, name: "远端小林", activity: "idle", pendingDecisionCount: 0, activeWorkers: null }],
          }),
        );
      } else if (mode === "oversized") {
        res.end(JSON.stringify({ generatedAt: now, pms: [], pad: "x".repeat(ROUTER_PEER_DIGEST_MAX_BYTES + 1024) }));
      } else {
        res.end(JSON.stringify({ generatedAt: now, pms: [] }));
      }
    });

    const registry = createRouterTargetRegistry({
      localPort: createLocalTargetPort({ deviceId: selfId, deviceName: () => "MacBook", ledger, uploadsDir }),
      peers: {
        selfId,
        list: () => [
          { id: selfId, name: "MacBook", platform: "darwin", self: true, online: true, link: "local", fingerprint: null },
          { id: remoteId, name: "Linux 工作站", platform: "linux", self: false, online: true, link: "lan", fingerprint: null },
        ],
        target: () => ({ name: "Linux 工作站", agent: peer.agent }),
      },
      uploadsDir,
      now: () => now,
    });
    const port = registry.portFor(remoteId)!;

    // 1. Malformed pms is rejected, never cached as ok, and backs off for ROUTER_PEER_OFFLINE_BACKOFF_MS.
    const r1 = await port.getDigest();
    expect(r1).toMatchObject({ online: false, digest: null });
    expect(r1.error).toContain("Linux 工作站");
    expect(requests).toBe(1);

    now += 1_000;
    const r1Cached = await port.getDigest();
    expect(r1Cached).toMatchObject({ online: false, digest: null });
    expect(requests).toBe(1);

    // 2. Malformed activeWorkers is also rejected after backoff expires.
    now += ROUTER_PEER_OFFLINE_BACKOFF_MS + 100;
    mode = "bad-workers";
    const r2 = await port.getDigest();
    expect(r2).toMatchObject({ online: false, digest: null });
    expect(requests).toBe(2);

    // 3. Oversized digest stream exceeding ROUTER_PEER_DIGEST_MAX_BYTES is rejected.
    now += ROUTER_PEER_OFFLINE_BACKOFF_MS + 100;
    mode = "oversized";
    const r3 = await port.getDigest();
    expect(r3).toMatchObject({ online: false, digest: null });
    expect(requests).toBe(3);

    // 4. Recovers cleanly once peer serves a valid digest after backoff expires.
    now += ROUTER_PEER_OFFLINE_BACKOFF_MS + 100;
    mode = "valid";
    const r4 = await port.getDigest();
    expect(r4).toEqual({ online: true, digest: { generatedAt: now, pms: [] } });
    expect(requests).toBe(4);
  });

  it("cancels an open chunked digest stream before the peer finishes responding once ROUTER_PEER_DIGEST_MAX_BYTES is exceeded", async () => {
    let resolveClosed: (info: { writableEnded: boolean }) => void = () => {};
    const closed = new Promise<{ writableEnded: boolean }>((resolve) => (resolveClosed = resolve));
    const peer = await fakePeer((req, res) => {
      if (!req.url.endsWith("/api/router/digest")) {
        res.writeHead(404).end("not found");
        return;
      }
      res.writeHead(200, { "content-type": "application/json", "transfer-encoding": "chunked" });
      res.once("close", () => resolveClosed({ writableEnded: res.writableEnded }));
      res.write('{"generatedAt":1,"pms":[],"pad":"');
      for (let i = 0; i < 17; i++) res.write("文".repeat(6_000));
      // Keep the response open so only client cancellation closes the socket.
    });
    const registry = createRouterTargetRegistry({
      localPort: createLocalTargetPort({ deviceId: selfId, deviceName: () => "MacBook", ledger, uploadsDir }),
      peers: {
        selfId,
        list: () => [
          { id: selfId, name: "MacBook", platform: "darwin", self: true, online: true, link: "local", fingerprint: null },
          { id: remoteId, name: "Linux 工作站", platform: "linux", self: false, online: true, link: "lan", fingerprint: null },
        ],
        target: () => ({ name: "Linux 工作站", agent: peer.agent }),
      },
      uploadsDir,
      now: () => now,
    });
    const res = await registry.portFor(remoteId)!.getDigest();
    expect(res).toMatchObject({ online: false, digest: null });
    expect(res.error).toContain("超过上限");
    expect(await closed).toEqual({ writableEnded: false });
  });
});
