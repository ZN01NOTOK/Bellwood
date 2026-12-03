import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { API_PATHS, utf8Bytes, type MemoryOwner } from "../../shared/index.ts";
import { createLedger, type SqliteLedger } from "../ledger/index.ts";
import type { Db } from "../store/index.ts";
import { openTestDb } from "../store/test-helpers.ts";
import { createUiServer } from "./server.ts";

describe("HTTP /api/memory/:ownerKey/files routes", () => {
  let root: string;
  let dataHome: string;
  let db: Db;
  let ledger: SqliteLedger;
  let app: ReturnType<typeof createUiServer>;
  let cookie: string;
  const host = "127.0.0.1:4318";
  const origin = `http://${host}`;
  const token = "memory-routes-test-token-123";

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), "ah-mem-routes-"));
    dataHome = join(root, "home");
    db = openTestDb();
    ledger = createLedger(db, {
      dataHome,
      pmHomeRoot: join(dataHome, "pms"),
      personasDir: join(dataHome, "personas"),
      pmMemoryDir: join(dataHome, "state", "pm-memory"),
      now: () => 1_770_000_000_000,
    });
    app = createUiServer({
      ledger,
      staticDir: root,
      uploadsDir: join(dataHome, "uploads"),
      sentFilesDir: join(dataHome, "sent-files"),
      token,
      port: 4318,
    });
    await app.ready();
    const login = await app.inject({ method: "GET", url: `/auth?token=${token}`, headers: { host } });
    cookie = String(login.headers["set-cookie"]).split(";")[0]!;
  });

  afterEach(async () => {
    await app.close();
    ledger.close?.();
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  const headers = () => ({ host, origin, cookie });

  it("lists, reads, writes, and deletes nested UTF-8 memory files via /api/memory/:ownerKey/files/*", async () => {
    const { pm } = ledger.createPm({ name: "Memory Routes PM", persona: "- [rule] Keep notes." });
    const owner: MemoryOwner = { kind: "pm", pmId: pm.id };

    const empty = await app.inject({ method: "GET", url: API_PATHS.memoryFiles(owner), headers: headers() });
    expect(empty.statusCode).toBe(200);
    expect(empty.json()).toEqual({ items: [], totalBytes: 0 });

    const nestedPath = "notes/a/说明 v1.md";
    const body = "# 嵌套说明\n\n细节在这里。\n";
    const put = await app.inject({
      method: "PUT",
      url: API_PATHS.memoryFile(owner, nestedPath),
      headers: headers(),
      payload: { content: body },
    });
    expect(put.statusCode).toBe(200);
    expect(put.json()).toMatchObject({
      file: { path: nestedPath, content: body, bytes: utf8Bytes(body) },
      totalBytes: utf8Bytes(body),
    });

    const tree = await app.inject({ method: "GET", url: API_PATHS.memoryFiles(owner), headers: headers() });
    expect(tree.statusCode).toBe(200);
    expect(tree.json().items.map((i: { path: string; isDir: boolean }) => `${i.isDir ? "d" : "f"}:${i.path}`)).toEqual([
      "d:notes",
      "d:notes/a",
      `f:${nestedPath}`,
    ]);
    expect(tree.json().totalBytes).toBe(utf8Bytes(body));

    const got = await app.inject({ method: "GET", url: API_PATHS.memoryFile(owner, nestedPath), headers: headers() });
    expect(got.statusCode).toBe(200);
    expect(got.json()).toMatchObject({ path: nestedPath, content: body, bytes: utf8Bytes(body) });

    const del = await app.inject({ method: "DELETE", url: API_PATHS.memoryFile(owner, nestedPath), headers: headers() });
    expect(del.statusCode).toBe(204);

    const after = await app.inject({ method: "GET", url: API_PATHS.memoryFiles(owner), headers: headers() });
    expect(after.statusCode).toBe(200);
    expect(after.json()).toEqual({ items: [], totalBytes: 0 });
  });

  it("rejects invalid owner keys, unknown role owners, traversal paths, archived PM writes, and legacy /api/pms/:id/memory-files routes", async () => {
    const { pm } = ledger.createPm({ name: "Guard PM", persona: "- [rule] ok" });
    const owner: MemoryOwner = { kind: "pm", pmId: pm.id };

    const badOwner = await app.inject({ method: "GET", url: "/api/memory/bad-key/files", headers: headers() });
    expect(badOwner.statusCode).toBe(400);

    const unknownRole = await app.inject({ method: "GET", url: "/api/memory/role:1/files", headers: headers() });
    expect(unknownRole.statusCode).toBe(404);

    const traversal = await app.inject({
      method: "PUT",
      url: `/api/memory/pm:${pm.id}/files/notes%2F..%2Fsecret.md`,
      headers: headers(),
      payload: { content: "x" },
    });
    expect(traversal.statusCode).toBe(400);

    for (const badPath of ["notes/bad?.md", "notes/trail.", "notes/a*b.md"]) {
      const badWrite = await app.inject({
        method: "PUT",
        url: API_PATHS.memoryFile(owner, badPath),
        headers: headers(),
        payload: { content: "x" },
      });
      expect(badWrite.statusCode, badPath).toBe(400);
    }

    const legacy = await app.inject({ method: "GET", url: `/api/pms/${pm.id}/memory-files`, headers: headers() });
    expect(legacy.statusCode).toBe(404);

    ledger.archivePm(pm.id);
    const archivedWrite = await app.inject({
      method: "PUT",
      url: API_PATHS.memoryFile(owner, "notes/a.md"),
      headers: headers(),
      payload: { content: "nope" },
    });
    expect(archivedWrite.statusCode).toBe(409);
  });

  it("blocks duplicate creation with HTTP 409 when createOnly is true and reports folder/file path collisions cleanly", async () => {
    const { pm } = ledger.createPm({ name: "Collision PM", persona: "- [rule] ok" });
    const owner: MemoryOwner = { kind: "pm", pmId: pm.id };

    const created = await app.inject({
      method: "PUT",
      url: API_PATHS.memoryFile(owner, "notes/topic.md"),
      headers: headers(),
      payload: { content: "# Original", createOnly: true },
    });
    expect(created.statusCode).toBe(200);

    const dup = await app.inject({
      method: "PUT",
      url: API_PATHS.memoryFile(owner, "notes/topic.md"),
      headers: headers(),
      payload: { content: "# Overwrite", createOnly: true },
    });
    expect(dup.statusCode).toBe(409);

    const stillOriginal = await app.inject({
      method: "GET",
      url: API_PATHS.memoryFile(owner, "notes/topic.md"),
      headers: headers(),
    });
    expect(stillOriginal.json().content).toBe("# Original");

    const folderCollision = await app.inject({
      method: "PUT",
      url: API_PATHS.memoryFile(owner, "notes"),
      headers: headers(),
      payload: { content: "conflict", createOnly: true },
    });
    expect(folderCollision.statusCode).toBe(409);
    expect(JSON.stringify(folderCollision.json())).not.toMatch(/symlink/i);
  });
});
