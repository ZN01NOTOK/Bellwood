import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { reapMarkedFixtures } from "../../e2e/harness.ts";
import { TEST_CHILD_EXIT_WAIT_MS, TEST_DAEMON_STOP_WAIT_MS } from "../../../src/shared/limits.ts";
import { killGroup } from "../lifecycle.ts";
import { EVAL_SCRIPTED_TRIAL_TIMEOUT_MS } from "../limits.ts";
import type { Slot } from "./score.ts";

export async function supervise(dir: string, slot: Slot, deadline = EVAL_SCRIPTED_TRIAL_TIMEOUT_MS) {
  const home = mkdtempSync("/tmp/ah-offline-");
  const child = fork(new URL("./run.ts", import.meta.url), [], {
    detached: true, execArgv: [],
    env: { HOME: home, TMPDIR: home, PATH: dirname(process.execPath) + ":/usr/bin:/bin" },
  });
  let reason = "";
  let timeout: NodeJS.Timeout | undefined;
  function cancel(signal: string) {
    if (reason) return;
    reason = signal;
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
    child.kill("SIGTERM");
    timeout = setTimeout(() => {
      if (child.pid && child.exitCode === null && child.signalCode === null) killGroup(child.pid);
    }, TEST_DAEMON_STOP_WAIT_MS + TEST_CHILD_EXIT_WAIT_MS);
  }
  const timer = setTimeout(() => cancel("timeout"), deadline);
  process.on("SIGTERM", cancel);
  process.on("SIGINT", cancel);
  try {
    const closed = once(child, "close");
    child.send({ slot, dir });
    const [code, signal] = await closed;
    if (reason || code !== 0) throw Error(`Trial interrupted (${reason || signal || code})`);
  } finally {
    clearTimeout(timer);
    clearTimeout(timeout);
    process.off("SIGTERM", cancel);
    process.off("SIGINT", cancel);
    for (const entry of readdirSync(home, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith("ah-e2e-")) continue;
      const fakeDir = join(home, entry.name, "fake");
      assert.equal(realpathSync(fakeDir), fakeDir);
      await reapMarkedFixtures(fakeDir);
    }
    rmSync(home, { recursive: true, force: true });
  }
}
