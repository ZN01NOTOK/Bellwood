import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  API_PATHS,
  ENTRY_ONLY_API_PREFIXES,
  MAX_PREVIEW_TEXT_BYTES,
  PROJECT_FILES_MAX_STREAM_BYTES,
  serverInfoFor,
  type PmId,
  type ProjectFolderId,
} from "../../shared/index.ts";
import { createLedger } from "../ledger/index.ts";
import { splitProxyUrl } from "../peers/proxy.ts";
import { createProjectFilesService } from "../project-files.ts";
import type { Db } from "../store/index.ts";
import { openTestDb } from "../store/test-helpers.ts";
import { createUiCtx } from "./context.ts";
import { contentSecurityPolicyFor, parseByteRange } from "./file-stream.ts";
import { registerProjectFileRoutes } from "./routes-project-files.ts";
import { createUiServer } from "./server.ts";
import { testLogin } from "./test-login.ts";

const TOKEN = "test-token-0123456789abcdef";
const PORT = 4399;
const HOST = `127.0.0.1:${PORT}`;
const ORIGIN = `http://127.0.0.1:${PORT}`;

let rootTmp: string;
let dataHome: string;
let userHome: string;
let mainDir: string;
let extraDir: string;
let uploadsDir: string;
let sentFilesDir: string;
let staticDir: string;
let db: Db;
let pmId: PmId;
let mainFolderId: ProjectFolderId;
let extraFolderId: ProjectFolderId;
let pmSessionId: number;
let cookie: string;
let app: FastifyInstance | null = null;

function setupEnv() {
  rootTmp = realpathSync(mkdtempSync(join(tmpdir(), "bw-proj-routes-")));
  dataHome = join(rootTmp, "data-home");
  userHome = join(rootTmp, "user-home");
  mainDir = join(rootTmp, "repo-main");
  extraDir = join(rootTmp, "repo-extra");
  uploadsDir = join(dataHome, "uploads");
  sentFilesDir = join(dataHome, "sent-files");
  staticDir = join(rootTmp, "static");
  for (const d of [join(dataHome, "state"), userHome, mainDir, extraDir, uploadsDir, sentFilesDir, staticDir]) {
    mkdirSync(d, { recursive: true });
  }
  writeFileSync(join(staticDir, "index.html"), "<!doctype html><title>Bellwood</title>");
  writeFileSync(join(mainDir, "README.md"), "# Unified Preview\n");
  writeFileSync(join(mainDir, "page.html"), "<html><body>preview</body></html>");
  writeFileSync(join(mainDir, "icon.svg"), "<svg xmlns='http://www.w3.org/2000/svg'></svg>");
  writeFileSync(join(mainDir, "run.sh"), "#!/bin/sh\necho hi\n");
  writeFileSync(join(mainDir, "big.log"), Buffer.alloc(MAX_PREVIEW_TEXT_BYTES + 2048, 0x78));
  writeFileSync(join(extraDir, "notes.txt"), "extra");
  writeFileSync(join(dataHome, "state", "hub.sqlite"), "secret");
  symlinkSync(join(dataHome, "state", "hub.sqlite"), join(mainDir, "leak.db"));

  db = openTestDb();
  const ledger = createLedger(db, {
    dataHome,
    userHome,
    pmHomeRoot: join(dataHome, "pms"),
    worktreesDir: join(dataHome, "worktrees"),
  });
  const created = ledger.createPm({
    name: "Lin",
    mode: "manage_only",
    vendor: "claude",
    persona: "Concise",
    folder: mainDir,
  });
  pmId = created.pm.id;
  pmSessionId = created.sessionId;
  ledger.hubCall(pmSessionId, "project.attach", { folder: extraDir });
  const folders = ledger.snapshot().folders;
  mainFolderId = folders.find((f) => f.isMain)!.id;
  extraFolderId = folders.find((f) => !f.isMain)!.id;
  cookie = testLogin(db, PORT).cookie();
  return ledger;
}

describe("Project files HTTP routes and Mesh proxy acceptance (real SQLite + real Fastify)", () => {
  let ledger: ReturnType<typeof setupEnv>;

  beforeEach(() => {
    app = null;
    ledger = setupEnv();
  });

  afterEach(async () => {
    if (app !== null) await app.close();
    db.close();
    rmSync(rootTmp, { recursive: true, force: true });
  });

  it("Regression: existing stored-files upload and range/CSP routes stay green and Mesh proxy splits project file paths", async () => {
    app = createUiServer({
      ledger,
      token: TOKEN,
      db,
      port: PORT,
      uploadsDir,
      sentFilesDir,
      staticDir,
    });
    const up = await app.inject({
      method: "POST",
      url: `${API_PATHS.uploads}?name=hello.txt`,
      headers: { host: HOST, origin: ORIGIN, cookie, "content-type": "application/octet-stream" },
      payload: Buffer.from("0123456789"),
    });
    expect(up.statusCode).toBe(200);
    const saved = up.json<{ id: string; name: string }>();

    const ranged = await app.inject({
      method: "GET",
      url: API_PATHS.upload(saved.id, saved.name),
      headers: { host: HOST, cookie, range: "bytes=0-3" },
    });
    expect(ranged.statusCode).toBe(206);
    expect(ranged.headers["content-range"]).toBe("bytes 0-3/10");
    expect(ranged.headers["x-content-type-options"]).toBe("nosniff");
    expect(ranged.headers["content-security-policy"]).toBe("sandbox; default-src 'none'");

    const deviceId = randomUUID();
    const listUrl = API_PATHS.pmFilesList(pmId, mainFolderId, "src");
    expect(ENTRY_ONLY_API_PREFIXES.some((p) => listUrl.startsWith(p))).toBe(false);
    expect(splitProxyUrl(`/d/${deviceId}${listUrl}`)).toEqual({ device: deviceId, rest: listUrl });
    expect(splitProxyUrl(`/d/${deviceId}/api/pms/${pmId}/files/../../auth`)).toBeNull();
  });

  it("S3, S8 & S9: serves list, search, ranged 206/416 content, sandbox CSP, and blocks hostile paths without leaking host paths", async () => {
    expect(parseByteRange("bytes=0-1048575", MAX_PREVIEW_TEXT_BYTES + 2048)).toEqual({ start: 0, end: MAX_PREVIEW_TEXT_BYTES - 1 });
    expect(parseByteRange("bytes=99999999-", 100)).toBe("unsatisfiable");
    expect(contentSecurityPolicyFor("text/plain", false)).toBe("sandbox; default-src 'none'");
    expect(contentSecurityPolicyFor("image/svg+xml", true)).toContain("style-src 'unsafe-inline'");
    expect(contentSecurityPolicyFor("text/html", true)).toBe("sandbox allow-scripts");
    expect(contentSecurityPolicyFor("text/html", false)).toBe("sandbox; default-src 'none'");

    const runOpen = vi.fn(async () => {});
    const service = createProjectFilesService({ ledger, dataHome, userHome });
    const ctx = createUiCtx({
      ledger,
      token: TOKEN,
      db,
      port: PORT,
      uploadsDir,
      sentFilesDir,
      staticDir,
      runOpen,
      serverInfo: serverInfoFor("darwin"),
    });
    app = ctx.app;
    registerProjectFileRoutes(app, ctx, service);

    const listRes = await app.inject({
      method: "GET",
      url: API_PATHS.pmFilesList(pmId, mainFolderId, ""),
      headers: { host: HOST, cookie },
    });
    expect(listRes.statusCode).toBe(200);
    expect(listRes.json<{ entries: Array<{ name: string }> }>().entries.some((e) => e.name === "README.md")).toBe(true);

    const rangeRes = await app.inject({
      method: "GET",
      url: `${API_PATHS.pmFilesContent(pmId, mainFolderId, "big.log")}&inline=1`,
      headers: { host: HOST, cookie, range: `bytes=0-${MAX_PREVIEW_TEXT_BYTES - 1}` },
    });
    expect(rangeRes.statusCode).toBe(206);
    expect(rangeRes.rawPayload.byteLength).toBe(MAX_PREVIEW_TEXT_BYTES);
    expect(rangeRes.headers["x-content-type-options"]).toBe("nosniff");
    expect(rangeRes.headers["content-security-policy"]).toBe("sandbox; default-src 'none'");

    const leakRes = await app.inject({
      method: "GET",
      url: API_PATHS.pmFilesContent(pmId, mainFolderId, "leak.db"),
      headers: { host: HOST, cookie },
    });
    expect([400, 403]).toContain(leakRes.statusCode);
    expect(leakRes.body).not.toContain(rootTmp);

    const searchRes = await app.inject({
      method: "GET",
      url: API_PATHS.pmFilesSearch(pmId, mainFolderId, "readme"),
      headers: { host: HOST, cookie },
    });
    expect(searchRes.statusCode).toBe(200);
    expect(searchRes.json<{ hits: Array<{ relPath: string }> }>().hits.map((h) => h.relPath)).toContain("README.md");
    await service.close();
  });

  it("S6, S8, S11 & S12: enforces detached folder denial, 413 stream cap, executable open block, and headless Linux action gating", async () => {
    expect(PROJECT_FILES_MAX_STREAM_BYTES).toBeGreaterThan(MAX_PREVIEW_TEXT_BYTES);
    const runOpen = vi.fn(async () => {});
    const service = createProjectFilesService({
      ledger,
      dataHome,
      userHome,
      maxStreamBytes: MAX_PREVIEW_TEXT_BYTES,
    });
    const linuxCtx = createUiCtx({
      ledger,
      token: TOKEN,
      db,
      port: PORT,
      uploadsDir,
      sentFilesDir,
      staticDir,
      runOpen,
      serverInfo: serverInfoFor("linux"),
    });
    app = linuxCtx.app;
    registerProjectFileRoutes(app, linuxCtx, service);

    const oversized = await app.inject({
      method: "GET",
      url: API_PATHS.pmFilesContent(pmId, mainFolderId, "big.log"),
      headers: { host: HOST, cookie },
    });
    expect(oversized.statusCode).toBe(413);

    const linuxAction = await app.inject({
      method: "POST",
      url: API_PATHS.pmFilesAction(pmId, "reveal"),
      headers: { host: HOST, origin: ORIGIN, cookie, "content-type": "application/json" },
      payload: { folderId: mainFolderId, relPath: "README.md" },
    });
    expect(linuxAction.statusCode).toBe(403);
    expect(runOpen).not.toHaveBeenCalled();

    await app.close();
    const darwinCtx = createUiCtx({
      ledger,
      token: TOKEN,
      db,
      port: PORT,
      uploadsDir,
      sentFilesDir,
      staticDir,
      runOpen,
      serverInfo: serverInfoFor("darwin"),
    });
    app = darwinCtx.app;
    registerProjectFileRoutes(app, darwinCtx, service);

    const execOpen = await app.inject({
      method: "POST",
      url: API_PATHS.pmFilesAction(pmId, "open"),
      headers: { host: HOST, origin: ORIGIN, cookie, "content-type": "application/json" },
      payload: { folderId: mainFolderId, relPath: "run.sh" },
    });
    expect(execOpen.statusCode).toBe(403);
    expect(runOpen).not.toHaveBeenCalled();

    ledger.hubCall(pmSessionId, "project.detach", { folder: extraDir });
    const detached = await app.inject({
      method: "GET",
      url: API_PATHS.pmFilesList(pmId, extraFolderId, ""),
      headers: { host: HOST, cookie },
    });
    expect([403, 404]).toContain(detached.statusCode);
    await service.close();
  });
});
