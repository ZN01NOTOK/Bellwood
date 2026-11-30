import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { API_PATHS, serverInfoFor } from "../../shared/index.ts";
import { createLedger } from "../ledger/index.ts";
import { approveNode, loginNode, startTestRelay } from "../mesh/test-helpers.ts";
import { startTestDevice } from "../peers/test-helpers.ts";
import { openTestDb } from "../store/test-helpers.ts";

it("reads project files through a trusted peer with byte ranges, sandbox headers and local-only desktop actions", async () => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "project-reader-")));
  const folder = join(tmp, "project");
  const dataHome = join(tmp, "hub");
  mkdirSync(folder);
  mkdirSync(dataHome);
  const name = "report.html";
  writeFileSync(join(folder, name), "<p>Review</p>");
  const db = openTestDb();
  const runOpen = vi.fn(async () => {});
  const ledger = createLedger(db, { dataHome, userHome: tmp, pmHomeRoot: join(dataHome, "pms"), worktreesDir: join(dataHome, "worktrees") });
  const pmId = ledger.createPm({ name: "Lin", mode: "manage_only", vendor: "claude", persona: "", folder }).pm.id;
  const folderId = ledger.pmProjectFolders!(pmId)![0]!.id;
  try {
    const relay = await startTestRelay();
    const entry = await startTestDevice({ relay });
    const peer = await startTestDevice({ relay, serverOptions: { ledger, uploadsDir: join(dataHome, "uploads"), serverInfo: serverInfoFor("darwin"), runOpen } });
    await loginNode(entry);
    await loginNode(peer);
    await approveNode(entry, peer);
    const prefix = "/d/" + peer.id;
    const list = await entry.browser(prefix + API_PATHS.pmFilesList(pmId, folderId, ""));
    expect(await list.json()).toMatchObject({ entries: [{ name }] });
    const content = prefix + API_PATHS.pmFilesContent(pmId, folderId, name);
    const response = await entry.browser(content, { headers: { range: "bytes=3-8" } });
    expect(response.status).toBe(206);
    expect(response.headers.get("accept-ranges")).toBe("bytes");
    expect(response.headers.get("content-range")).toBe("bytes 3-8/13");
    expect(response.headers.get("etag")).toBeTruthy();
    expect(await response.text()).toBe("Review");
    expect(response.headers.get("content-security-policy")).toBe("sandbox; default-src 'none'");
    const inline = await entry.browser(content + "&inline=1");
    expect(inline.headers.get("content-security-policy")).toBe("sandbox allow-scripts");
    expect(await inline.text()).toBe("<p>Review</p>");
    const action = API_PATHS.pmFilesAction(pmId, "reveal");
    const body = { folderId, relPath: name };
    expect((await entry.browser(prefix + action, { method: "POST", body })).status).toBe(403);
    expect(runOpen).not.toHaveBeenCalled();
    expect((await peer.browser(action, { method: "POST", body })).status).toBe(200);
    expect(runOpen).toHaveBeenCalledOnce();
    await peer.close();
  } finally {
    db.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});
