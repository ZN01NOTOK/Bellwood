import { openTestDb } from "../../src/daemon/store/test-helpers.ts";
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ENV_SESSION_OWNER_TAG } from "../../src/shared/limits.ts";
import { createDefaultPtyDriver } from "../../src/daemon/platform/pty.ts";
import { createProcessLedger } from "../../src/daemon/process-ledger.ts";
import { createTerminalManager } from "../../src/daemon/terminal/manager.ts";

const [role, root, nonce, folder] = process.argv.slice(2) as [string, string, string, string];
const script = fileURLToPath(import.meta.url);
const inside = join(root, "project");
const outside = join(root, "sibling");

if (role === "owner") {
  const native = createDefaultPtyDriver();
  const ledger = createProcessLedger({ file: join(root, "children.json") });
  const target = folder === "home"
    ? { pmId: 1, target: { kind: "home" as const }, folderName: "~", cwd: inside, archived: false }
    : { pmId: 1, target: { kind: "folder" as const, folderId: Number(folder) }, folderName: "project", cwd: inside, archived: false };
  const manager = createTerminalManager({
    db: openTestDb(),
    targets: { resolve: () => target },
    tagNonce: nonce, processLedger: ledger,
    ptyDriver: { spawn: (opts) => native.spawn({ ...opts, program: process.execPath, args: [script, "pty", root, nonce, folder] }) },
  });
  await manager.open(1);
  await ledger.settled();
  process.send?.("tracked");
} else if (role === "pty") {
  for (const [name, cwd] of [["inside", inside], ["outside", outside]] as const) {
    spawn(process.execPath, [script, name, root, nonce, folder], { cwd, detached: true, stdio: "ignore" }).unref();
  }
}

if (role !== "owner") {
  writeFileSync(join(root, role + ".json"), JSON.stringify({ pid: process.pid, cwd: process.cwd(), tag: process.env[ENV_SESSION_OWNER_TAG] }));
}
setTimeout(() => process.exit(0), 30_000);
