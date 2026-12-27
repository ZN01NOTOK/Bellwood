import { renameSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { ListTerminalsResponse } from "../../shared/index.ts";
import { approveNode, loginNode, waitFor } from "../mesh/test-helpers.ts";
import { createDefaultPtyDriver } from "../platform/pty.ts";
import { openTestDb } from "../store/test-helpers.ts";
import { createTerminalManager } from "../terminal/manager.ts";
import { startTestAccount } from "./test-helpers.ts";

it("rejects a stale switch and launch over the mesh after a new instance pairs under the same ID", async () => {
  const db = openTestDb();
  db.run("INSERT INTO pms (id, name, created_at) VALUES (1, 'test', 1)");
  const driver = createDefaultPtyDriver();
  const terminals = createTerminalManager({
    db, tagNonce: "test", designBinary: () => process.execPath,
    targets: { resolve: () => ({ pmId: 1, cwd: process.cwd(), folderName: "sample", target: { kind: "folder", folderId: 1 }, archived: false }) },
    ptyDriver: { spawn: (options) => driver.spawn({ ...options, program: process.execPath, args: ["-e", "process.stdin.resume()"] }) },
  });
  try {
    const { devices } = await startTestAccount(2, { serverOptions: { terminals } });
    const entry = devices[0]!;
    const peer = devices[1]!;
    const path = `/d/${peer.id}/api/pms/1/terminals`;
    const list = async (suffix = "") => (await entry.browser(path + suffix)).json() as Promise<ListTerminalsResponse>;
    const post = (body: object) => entry.browser(path, { method: "POST", body });
    const { terminal } = await terminals.open(1);
    const before = await list();
    const design = before.terminals[0]!.designTarget;
    expect(design?.bootId).toBe(before.bootId);
    const fingerprint = entry.mesh.trust.get(peer.id)!.fingerprint;
    await peer.stop();
    await waitFor(() => !entry.mesh.isOnline(peer.id));
    // Replace only this disposable peer's identity, keeping even the same terminal UUID as a control.
    renameSync(join(peer.dir, "state"), join(peer.dir, "previous"));
    await peer.restart();
    await loginNode(peer);
    await approveNode(entry, peer);
    await waitFor(() => entry.mesh.isOnline(peer.id) && peer.mesh.isOnline(entry.id));
    expect(entry.mesh.trust.get(peer.id)!.fingerprint).not.toBe(fingerprint);
    expect((await post({ design, switchFrom: terminal.id })).status).toBe(409);
    expect(terminals.get(terminal.id)?.status).toBe("running");
    const current = (await list()).terminals[0]!.designTarget;
    expect(current?.bootId).not.toBe(before.bootId);
    expect((await post({ design: current, switchFrom: terminal.id })).status).toBe(204);
    expect((await post({ design, clientId: "old" })).status).toBe(409);
    expect(terminals.list()).toHaveLength(0);
    expect((await post({ design: current, clientId: "new" })).status).toBe(200);
    const opened = await list("?clientId=new");
    expect(opened.terminals[0]?.design).toBe(true);
    expect(opened.receiptId).toBe(opened.terminals[0]?.id);
    expect((await list("?clientId=old")).receiptId).toBeNull();
  } finally {
    await terminals.shutdown();
    db.close();
  }
}, 30_000);
