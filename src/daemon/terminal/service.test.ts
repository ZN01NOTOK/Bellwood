import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createLedger } from "../ledger/index.ts";
import { createProcessLedger } from "../process-ledger.ts";
import { createDefaultPtyDriver } from "../platform/pty.ts";
import { openTestDb } from "../store/test-helpers.ts";
import { startProjectTerminals } from "./service.ts";

it("opens the attached ledger folder in a native PTY and ends it when its PM is archived", async () => {
  const root = mkdtempSync(join(tmpdir(), "terminal-service-"));
  const db = openTestDb();
  const ledger = createLedger(db, { dataHome: join(root, "state"), pmHomeRoot: join(root, "pms"), personasDir: join(root, "personas") });
  const processLedger = createProcessLedger({ file: join(root, "children.json") });
  const terminals = await startProjectTerminals(db, ledger, processLedger, randomUUID(), () => {});
  try {
    const pm = ledger.createPm({ name: "Test", mode: "manage_only", persona: "Testing" });
    ledger.hubCall(pm.sessionId, "project.create", { folder: root });
    const { terminal } = await terminals.open(pm.pm.id);
    expect(terminal.folderName).toBe(root.split(/[\\/]/).at(-1));
    const closed = new Promise<void>((resolve) => {
      expect(terminals.attach(terminal.id, {
        bufferedAmount: 0, readyState: 1, send() {}, close() { resolve(); },
        onMessage: () => () => {}, onClose: () => () => {},
      })).toBe(true);
    });
    ledger.archivePm(pm.pm.id);
    await closed;
    expect(terminals.get(terminal.id)?.closeReason).toBe("pm_archived");
    await expect(terminals.open(pm.pm.id)).rejects.toMatchObject({ statusCode: 409 });
  } finally {
    await terminals.shutdown();
    await processLedger.shutdown();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("starts a child with interactive stdin and stdout on the native console", async () => {
  const proc = createDefaultPtyDriver().spawn({
    program: process.execPath,
    args: ["-e", "console.log('tty=' + process.stdin.isTTY + ',' + process.stdout.isTTY); process.stdin.once('data', () => process.exit(0))"],
    cols: 90, rows: 32, cwd: tmpdir(), env: Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
  });
  let output = "";
  let ended = false;
  const exited = new Promise<void>((resolve) => proc.onExit(() => { ended = true; resolve(); }));
  proc.onData((data) => { output += data; });
  try {
    await expect.poll(() => output, { timeout: 10_000 }).toContain("tty=true,true");
    proc.write("done\r");
    await exited;
  } finally {
    if (!ended) proc.kill();
  }
});
