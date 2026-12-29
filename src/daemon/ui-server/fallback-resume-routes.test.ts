import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { API_PATHS, LedgerRequestError } from "../../shared/index.ts";
import { openTestDb } from "../store/test-helpers.ts";
import type { Db } from "../store/index.ts";
import { FakeLedger } from "./fake-ledger.ts";
import { createUiServer } from "./server.ts";
import { testLogin } from "./test-login.ts";

const TOKEN = "test-token-0123456789abcdef";
const PORT = 4001;
const HOST = `127.0.0.1:${PORT}`;
const ORIGIN = `http://127.0.0.1:${PORT}`;

let staticDir: string;
let uploadsDir: string;
let sentFilesDir: string;
let ledger: FakeLedger;
let db: Db;
let app: FastifyInstance;
let cookie: string;

beforeEach(async () => {
  staticDir = mkdtempSync(join(tmpdir(), "hub-fb-static-"));
  uploadsDir = join(mkdtempSync(join(tmpdir(), "hub-fb-uploads-")), "uploads");
  sentFilesDir = join(uploadsDir, "..", "sent-files");
  writeFileSync(join(staticDir, "index.html"), "<!doctype html><title>agent-hub</title>");
  ledger = new FakeLedger();
  ledger.snapshotValue = {
    ...ledger.snapshotValue,
    fallback: "off",
    pms: [
      { id: 3, name: "小林", vendor: "claude", defaultModel: null, effort: null, personaFile: null, createdAt: 1, fallback: "default" },
      { id: 4, name: "已归档", vendor: "claude", defaultModel: null, effort: null, personaFile: null, createdAt: 1, archivedAt: 500, fallback: "default" },
    ],
  };
  db = openTestDb();
  cookie = testLogin(db, PORT).cookie();
  app = createUiServer({ ledger: ledger.asLedger(), token: TOKEN, staticDir, uploadsDir, sentFilesDir, port: PORT, db });
  await app.ready();
});

afterEach(async () => {
  await app.close();
  db.close();
  rmSync(staticDir, { recursive: true, force: true });
  rmSync(join(uploadsDir, ".."), { recursive: true, force: true });
});

function call(method: "GET" | "POST" | "PUT", url: string, body?: unknown) {
  return app.inject({
    method,
    url,
    headers: {
      host: HOST,
      origin: ORIGIN,
      cookie,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { payload: JSON.stringify(body) } : {}),
  });
}

describe("Fallback and turn-resume HTTP routes", () => {
  it("POST /api/messages/:id/retry accepts empty body or { vendor } and rejects bad bodies", async () => {
    const bare = await call("POST", API_PATHS.retryMessage(11));
    expect(bare.statusCode).toBe(202);
    expect(bare.json()).toEqual({ messageId: 11 });

    const withVendor = await call("POST", API_PATHS.retryMessage(12), { vendor: "codex" });
    expect(withVendor.statusCode).toBe(202);
    expect(withVendor.json()).toEqual({ messageId: 12 });

    expect(ledger.retriedCalls).toEqual([{ messageId: 11 }, { messageId: 12, vendor: "codex" }]);

    expect((await call("POST", API_PATHS.retryMessage(13), { vendor: "unknown" })).statusCode).toBe(400);
    expect((await call("POST", API_PATHS.retryMessage(13), { extra: 1 })).statusCode).toBe(400);
  });

  it("POST /api/turns/:id/continue calls ledger.continueTurn with optional vendor and maps 409", async () => {
    const bare = await call("POST", API_PATHS.continueTurn(7));
    expect(bare.statusCode).toBe(202);
    expect(bare.json()).toEqual({ messageId: 700 });

    const withVendor = await call("POST", API_PATHS.continueTurn(8), { vendor: "agy" });
    expect(withVendor.statusCode).toBe(202);
    expect(withVendor.json()).toEqual({ messageId: 800 });

    expect(ledger.continuedCalls).toEqual([{ turnId: 7 }, { turnId: 8, vendor: "agy" }]);

    ledger.failWith = new LedgerRequestError("conflict", "不能续跑");
    expect((await call("POST", API_PATHS.continueTurn(9))).statusCode).toBe(409);
  });

  it("accepts only integer handover settings in range", async () => {
    for (const tokens of [255999, 800001, 400000.1, "500000", null]) {
      expect((await call("PUT", API_PATHS.handoverThreshold, { tokens })).statusCode).toBe(400);
    }
    for (const tokens of [256000, 456789, 800000]) {
      expect((await call("PUT", API_PATHS.handoverThreshold, { tokens })).json()).toEqual({ tokens });
    }
  });

  it("PUT /api/fallback updates default fallback and GET /api/fallback does not exist", async () => {
    expect((await call("GET", API_PATHS.fallback)).statusCode).toBe(404);

    const on = await call("PUT", API_PATHS.fallback, { vendor: "codex" });
    expect(on.statusCode).toBe(200);
    expect(on.json()).toEqual({ vendor: "codex" });

    const off = await call("PUT", API_PATHS.fallback, { vendor: "off" });
    expect(off.statusCode).toBe(200);
    expect(off.json()).toEqual({ vendor: "off" });

    expect(ledger.fallbackCalls).toEqual(["codex", "off"]);
    expect((await call("PUT", API_PATHS.fallback, { vendor: "default" })).statusCode).toBe(400);
  });

  it("PUT /api/pms/:id/fallback validates three-state choices and maps ledger errors", async () => {
    const r1 = await call("PUT", API_PATHS.pmFallback(3), { vendor: "off" });
    expect(r1.statusCode).toBe(200);
    expect(r1.json()).toMatchObject({ pm: { id: 3, fallback: "off" } });

    const r2 = await call("PUT", API_PATHS.pmFallback(3), { vendor: "default" });
    expect(r2.statusCode).toBe(200);
    expect(r2.json()).toMatchObject({ pm: { id: 3, fallback: "default" } });

    expect((await call("PUT", API_PATHS.pmFallback(4), { vendor: "codex" })).statusCode).toBe(409);
    expect((await call("PUT", API_PATHS.pmFallback(999), { vendor: "codex" })).statusCode).toBe(404);
    expect((await call("PUT", API_PATHS.pmFallback(3), { vendor: "nope" })).statusCode).toBe(400);
  });
});
