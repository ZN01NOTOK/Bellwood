import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  API_PATHS,
  DESKTOP_WINDOW_MIN_HEIGHT_BOUNDS_PX,
  DESKTOP_WINDOW_MIN_WIDTH_BOUNDS_PX,
  ENTRY_ONLY_API_PREFIXES,
  type DesktopWindowMinSizeRequest,
} from "../shared/index.ts";
import {
  clampDesktopWindowMinSize,
  createDesktopWindowBridge,
  deriveWindowMinSizeBridgeUrl,
} from "./desktop-window.ts";
import { openTestDb } from "./store/test-helpers.ts";
import { FakeLedger } from "./ui-server/fake-ledger.ts";
import { createUiServer } from "./ui-server/server.ts";
import { loginCookie } from "./ui-server/test-login.ts";

interface CapturedBridgeRequest {
  method: string | undefined;
  url: string | undefined;
  authorization: string | undefined;
  body: string;
}

async function startMockLoopbackBridge(
  responder: (req: CapturedBridgeRequest, res: ServerResponse) => void,
): Promise<{ dialogUrl: string; requests: CapturedBridgeRequest[]; close: () => Promise<void> }> {
  const requests: CapturedBridgeRequest[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const captured: CapturedBridgeRequest = {
        method: req.method,
        url: req.url,
        authorization: req.headers.authorization,
        body: Buffer.concat(chunks).toString("utf8"),
      };
      requests.push(captured);
      responder(captured, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    dialogUrl: `http://127.0.0.1:${port}/pick-folder`,
    requests,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

describe("desktop window minSize daemon bridge acceptance (new and changed behavior)", () => {
  it("D1: deriveWindowMinSizeBridgeUrl accepts only loopback 127.0.0.1 HTTP URLs with explicit port", () => {
    expect(deriveWindowMinSizeBridgeUrl("http://127.0.0.1:51234/pick-folder")).toBe("http://127.0.0.1:51234/window-min-size");
    expect(deriveWindowMinSizeBridgeUrl("https://127.0.0.1:51234/pick-folder")).toBeNull();
    expect(deriveWindowMinSizeBridgeUrl("http://localhost:51234/pick-folder")).toBeNull();
    expect(deriveWindowMinSizeBridgeUrl("http://192.168.1.5:51234/pick-folder")).toBeNull();
    expect(deriveWindowMinSizeBridgeUrl("http://127.0.0.1/pick-folder")).toBeNull();
    expect(deriveWindowMinSizeBridgeUrl("not-a-url")).toBeNull();
  });

  it("D2: clampDesktopWindowMinSize clamps positive out-of-range dimensions and rejects non-finite or non-positive values", () => {
    expect(clampDesktopWindowMinSize({ width: 1040.4, height: 560.2 })).toEqual({ width: 1040, height: 560 });
    expect(clampDesktopWindowMinSize({ width: 200, height: 100 })).toEqual({
      width: DESKTOP_WINDOW_MIN_WIDTH_BOUNDS_PX.min,
      height: DESKTOP_WINDOW_MIN_HEIGHT_BOUNDS_PX.min,
    });
    expect(clampDesktopWindowMinSize({ width: 99999, height: 99999 })).toEqual({
      width: DESKTOP_WINDOW_MIN_WIDTH_BOUNDS_PX.max,
      height: DESKTOP_WINDOW_MIN_HEIGHT_BOUNDS_PX.max,
    });
    expect(clampDesktopWindowMinSize({ width: 0, height: 560 })).toBeNull();
    expect(clampDesktopWindowMinSize({ width: -960, height: 560 })).toBeNull();
    expect(clampDesktopWindowMinSize({ width: Number.NaN, height: 560 })).toBeNull();
    expect(clampDesktopWindowMinSize({ width: 960, height: Number.POSITIVE_INFINITY })).toBeNull();
  });

  it("D3: createDesktopWindowBridge relays Bearer-authenticated POST /window-min-size over real loopback HTTP and tolerates 404 on older Windows hosts", async () => {
    const token = "bridge-secret-token-0123456789";
    let mode: "ok" | "legacy-404" | "redirect" = "ok";
    const mock = await startMockLoopbackBridge((captured, res) => {
      if (mode === "legacy-404") {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "not_found" }));
        return;
      }
      if (mode === "redirect") {
        res.writeHead(302, { location: "http://127.0.0.1:1/escape" });
        res.end();
        return;
      }
      const parsed = JSON.parse(captured.body) as DesktopWindowMinSizeRequest;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ applied: true, width: parsed.width, height: parsed.height }));
    });

    try {
      const bridge = createDesktopWindowBridge({ dialogUrl: mock.dialogUrl, bridgeToken: token });
      const applied = await bridge.setMinSize({ width: 1040, height: 560 });
      expect(applied).toEqual({ applied: true, width: 1040, height: 560 });
      expect(mock.requests[0]).toMatchObject({
        method: "POST",
        url: "/window-min-size",
        authorization: `Bearer ${token}`,
      });

      mode = "legacy-404";
      const legacy = await bridge.setMinSize({ width: 1120, height: 560 });
      expect(legacy).toEqual({ applied: false, width: 1120, height: 560 });

      mode = "redirect";
      const redirected = await bridge.setMinSize({ width: 960, height: 560 });
      expect(redirected).toEqual({ applied: false, width: 960, height: 560 });
    } finally {
      await mock.close();
    }
  });

  describe("D4: POST /api/desktop/window-min-size on real createUiServer", () => {
    const TOKEN = "desktop-window-ui-token-0123456789";
    const PORT = 4399;
    const HOST = `127.0.0.1:${PORT}`;
    const ORIGIN = `http://${HOST}`;
    let root: string;
    let db = openTestDb();
    let app: FastifyInstance;
    let cookie: string;

    beforeAll(async () => {
      root = realpathSync(mkdtempSync(join(tmpdir(), "hub-desktop-window-")));
      app = createUiServer({
        ledger: new FakeLedger().asLedger(),
        token: TOKEN,
        staticDir: join(root, "no-static"),
        uploadsDir: join(root, "uploads"),
        sentFilesDir: join(root, "sent-files"),
        port: PORT,
        db,
      });
      await app.ready();
      cookie = await loginCookie(app, { token: TOKEN, port: PORT });
    });

    afterAll(async () => {
      await app.close();
      db.close();
      rmSync(root, { recursive: true, force: true });
    });

    it("guards the prefix in ENTRY_ONLY_API_PREFIXES, rejects invalid or unauthenticated requests, and invokes the configured bridge", async () => {
      expect(ENTRY_ONLY_API_PREFIXES).toContain("/api/desktop/");

      const unauth = await app.inject({
        method: "POST",
        url: API_PATHS.desktopWindowMinSize,
        headers: { host: HOST, origin: ORIGIN, "content-type": "application/json" },
        payload: JSON.stringify({ width: 1040, height: 560 }),
      });
      expect(unauth.statusCode).toBe(401);

      const invalid = await app.inject({
        method: "POST",
        url: API_PATHS.desktopWindowMinSize,
        headers: { host: HOST, origin: ORIGIN, cookie, "content-type": "application/json" },
        payload: JSON.stringify({ width: -10, height: 560 }),
      });
      expect(invalid.statusCode).toBe(400);

      const ok = await app.inject({
        method: "POST",
        url: API_PATHS.desktopWindowMinSize,
        headers: { host: HOST, origin: ORIGIN, cookie, "content-type": "application/json" },
        payload: JSON.stringify({ width: 1040, height: 560 }),
      });
      expect(ok.statusCode).toBe(200);
      expect(ok.json()).toEqual({ applied: false, width: 1040, height: 560 });
    });
  });
});
