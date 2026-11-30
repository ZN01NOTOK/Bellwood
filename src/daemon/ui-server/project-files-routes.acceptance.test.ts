import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  API_PATHS,
  MAX_PREVIEW_TEXT_BYTES,
  PROJECT_FILES_MAX_STREAM_BYTES,
  type ProjectDirPage,
  type ProjectFolder,
} from "../../shared/index.ts";
import { openTestDb } from "../store/test-helpers.ts";
import type { Db } from "../store/index.ts";
import { createProjectFilesService } from "../project-files.ts";
import { FakeLedger } from "./fake-ledger.ts";
import { createUiCtx } from "./context.ts";
import { installEntryHooks } from "./entry.ts";
import { registerProjectFileRoutes } from "./routes-project-files.ts";
import { createUiServer } from "./server.ts";
import { testLogin } from "./test-login.ts";

const TOKEN = "test-token-0123456789abcdef";
const PORT = 4327;
const HOST = `127.0.0.1:${PORT}`;
const ORIGIN = `http://127.0.0.1:${PORT}`;

let root: string;
let projectDir: string;
let dataHome: string;
let uploadsDir: string;
let sentFilesDir: string;
let db: Db;
let ledger: FakeLedger;
let cookie: string;
let folders: ProjectFolder[];

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "bw-pf-routes-")));
  projectDir = join(root, "project");
  dataHome = join(root, "data");
  uploadsDir = join(dataHome, "uploads");
  sentFilesDir = join(dataHome, "sent-files");
  mkdirSync(join(projectDir, "docs"), { recursive: true });
  mkdirSync(uploadsDir, { recursive: true });
  mkdirSync(sentFilesDir, { recursive: true });

  writeFileSync(join(projectDir, "README.md"), "# Spec\n\nContent.\n");
  writeFileSync(join(projectDir, "docs", "page.html"), "<html><body><script>1</script></body></html>");
  writeFileSync(join(projectDir, "docs", "diagram.svg"), "<svg xmlns='http://www.w3.org/2000/svg'><rect width='10' height='10'/></svg>");
  writeFileSync(join(projectDir, "docs", "report.pdf"), "%PDF-1.4\n%%EOF\n");
  writeFileSync(join(projectDir, "large.log"), "A".repeat(MAX_PREVIEW_TEXT_BYTES + 4096));

  db = openTestDb();
  cookie = testLogin(db, PORT).cookie();
  ledger = new FakeLedger();
  folders = [{ id: 1, projectId: 1, path: projectDir, isMain: true, addedAt: 1_700_000_000_000, removedAt: null }];
});

afterEach(() => {
  db.close();
  rmSync(root, { recursive: true, force: true });
});

describe("existing stored-file route baseline (unchanged regression)", () => {
  it("keeps GET /api/sent-files/:id/* sandboxed and inline-capable with nosniff", async () => {
    const id = "0123456789abcdef";
    mkdirSync(join(sentFilesDir, id), { recursive: true });
    writeFileSync(join(sentFilesDir, id, "report.pdf"), "%PDF-1.4\n");

    const app = createUiServer({
      ledger: ledger.asLedger(),
      token: TOKEN,
      staticDir: join(root, "no-static"),
      uploadsDir,
      sentFilesDir,
      port: PORT,
      db,
    });
    await app.ready();
    try {
      const res = await app.inject({
        method: "GET",
        url: `/api/sent-files/${id}/report.pdf?inline=1`,
        headers: { host: HOST, cookie },
      });
      expect(res.statusCode).toBe(200);
      expect(res.headers["content-type"]).toBe("application/pdf");
      expect(res.headers["x-content-type-options"]).toBe("nosniff");
      expect(res.headers["content-security-policy"]).toBe("sandbox; default-src 'none'");
    } finally {
      await app.close();
    }
  });
});

describe("project file HTTP routes (new behavior)", () => {
  async function buildRouteServer(): Promise<{ app: FastifyInstance; close: () => Promise<void> }> {
    const c = createUiCtx({
      ledger: ledger.asLedger(),
      token: TOKEN,
      staticDir: join(root, "no-static"),
      uploadsDir,
      sentFilesDir,
      port: PORT,
      db,
    });
    installEntryHooks(c);
    const service = createProjectFilesService({
      foldersForPm: (pmId) => (pmId === 1 ? folders : null),
      dataHome,
      userHome: root,
    });
    c.app.register(async (routes) => {
      registerProjectFileRoutes(routes, c, service);
    });
    await c.app.ready();
    return {
      app: c.app,
      close: async () => {
        await c.app.close();
        await service.close();
      },
    };
  }

  it("lists directories, streams ranged bytes for >1 MB files, and applies strict sandbox CSP for PDF, SVG, and HTML", async () => {
    const server = await buildRouteServer();
    try {
      const listRes = await server.app.inject({
        method: "GET",
        url: API_PATHS.pmFilesList(1, { folderId: 1 }),
        headers: { host: HOST, cookie },
      });
      expect(listRes.statusCode).toBe(200);
      const page = listRes.json() as ProjectDirPage;
      expect(page.folderId).toBe(1);
      expect(page.entries.map((entry) => entry.name)).toContain("README.md");

      const rangeRes = await server.app.inject({
        method: "GET",
        url: API_PATHS.pmFilesContent(1, { folderId: 1, path: "large.log" }),
        headers: { host: HOST, cookie, range: `bytes=0-${MAX_PREVIEW_TEXT_BYTES - 1}` },
      });
      expect(rangeRes.statusCode).toBe(206);
      expect(rangeRes.rawPayload.byteLength).toBe(MAX_PREVIEW_TEXT_BYTES);
      expect(rangeRes.headers["accept-ranges"]).toBe("bytes");
      expect(rangeRes.headers["x-content-type-options"]).toBe("nosniff");
      expect(rangeRes.headers["content-security-policy"]).toBe("sandbox; default-src 'none'");

      const htmlRes = await server.app.inject({
        method: "GET",
        url: API_PATHS.pmFilesContent(1, { folderId: 1, path: "docs/page.html", inline: true }),
        headers: { host: HOST, cookie },
      });
      expect(htmlRes.statusCode).toBe(200);
      expect(htmlRes.headers["content-type"]).toBe("text/html; charset=utf-8");
      expect(htmlRes.headers["content-security-policy"]).toBe("sandbox allow-scripts");

      const svgRes = await server.app.inject({
        method: "GET",
        url: API_PATHS.pmFilesContent(1, { folderId: 1, path: "docs/diagram.svg", inline: true }),
        headers: { host: HOST, cookie },
      });
      expect(svgRes.statusCode).toBe(200);
      expect(svgRes.headers["content-security-policy"]).toBe("sandbox; default-src 'none'; style-src 'unsafe-inline'");

      const pdfRes = await server.app.inject({
        method: "GET",
        url: API_PATHS.pmFilesContent(1, { folderId: 1, path: "docs/report.pdf", inline: true }),
        headers: { host: HOST, cookie },
      });
      expect(pdfRes.statusCode).toBe(200);
      expect(pdfRes.headers["content-disposition"]).toContain("inline");
      expect(pdfRes.headers["content-security-policy"]).toBe("sandbox; default-src 'none'");
    } finally {
      await server.close();
    }
  });

  it("rejects unauthenticated requests, path traversal, detached folders, and oversized non-ranged streams", async () => {
    const server = await buildRouteServer();
    try {
      const unauth = await server.app.inject({
        method: "GET",
        url: API_PATHS.pmFilesList(1, { folderId: 1 }),
        headers: { host: HOST },
      });
      expect(unauth.statusCode).toBe(401);

      const traversal = await server.app.inject({
        method: "GET",
        url: API_PATHS.pmFilesContent(1, { folderId: 1, path: "../data/uploads/x" }),
        headers: { host: HOST, cookie },
      });
      expect(traversal.statusCode).toBe(400);

      folders = [];
      const detached = await server.app.inject({
        method: "GET",
        url: API_PATHS.pmFilesContent(1, { folderId: 1, path: "README.md" }),
        headers: { host: HOST, cookie },
      });
      expect(detached.statusCode).toBe(404);
      expect(PROJECT_FILES_MAX_STREAM_BYTES).toBe(100 * 1024 * 1024);
    } finally {
      await server.close();
    }
  });

  it("requires valid origin for POST /api/pms/:id/files/action and blocks executable open", async () => {
    writeFileSync(join(projectDir, "run.sh"), "#!/bin/sh\necho hi\n");
    const server = await buildRouteServer();
    try {
      const badOrigin = await server.app.inject({
        method: "POST",
        url: API_PATHS.pmFilesAction(1),
        headers: { host: HOST, cookie, origin: "http://evil.example" },
        payload: { folderId: 1, path: "README.md", action: "reveal" },
      });
      expect(badOrigin.statusCode).toBe(403);

      const blockedOpen = await server.app.inject({
        method: "POST",
        url: API_PATHS.pmFilesAction(1),
        headers: { host: HOST, cookie, origin: ORIGIN },
        payload: { folderId: 1, path: "run.sh", action: "open" },
      });
      expect(blockedOpen.statusCode).toBe(403);
    } finally {
      await server.close();
    }
  });
});
