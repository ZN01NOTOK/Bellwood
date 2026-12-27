import { spawn } from "node:child_process";
import { once } from "node:events";
import { renameSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { TEST_DAEMON_STOP_WAIT_MS } from "../../../src/shared/limits.ts";
import { EVAL_SCRIPTED_TRIAL_TIMEOUT_MS } from "../limits.ts";
import type { Slot } from "./score.ts";

export async function supervise(dir: string, slot: Slot, deadline = EVAL_SCRIPTED_TRIAL_TIMEOUT_MS) {
  const reaper = fileURLToPath(new URL("../../linux/reap.py", import.meta.url));
  const run = fileURLToPath(new URL("./run.ts", import.meta.url));
  const child = spawn("/usr/bin/python3", ["-I", reaper, "offline", String(deadline), String(TEST_DAEMON_STOP_WAIT_MS),
    process.execPath, run, "--trial"], {
    detached: true, stdio: ["pipe", "inherit", "inherit"], env: { PATH: dirname(process.execPath) + ":/usr/bin:/bin" },
  });
  let cancelled = false;
  function cancel() {
    cancelled = true;
    child.stdin.end();
  }
  process.on("SIGTERM", cancel);
  process.on("SIGINT", cancel);
  try {
    const closed = once(child, "close");
    child.stdin.on("error", cancel);
    child.stdin.write(JSON.stringify({ slot, dir }) + "\n");
    const [code, signal] = await closed;
    if (cancelled || code !== 0) throw Error(`Trial interrupted (${signal ?? code})`);
    renameSync(join(dir, slot.source + ".pending"), join(dir, slot.source + ".json"));
  } finally {
    process.off("SIGTERM", cancel);
    process.off("SIGINT", cancel);
  }
}
