import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { osSandboxAvailable } from "../../src/daemon/driver/write-scope.ts";
import { shortTmp } from "../e2e/harness.ts";
import { sandboxAllowsNestedSandbox } from "../sandbox-probes.ts";
import { ROUTER } from "./isolation.ts";
import { EVAL_SCRIPTED_TRIAL_TIMEOUT_MS } from "./limits.ts";
import { scenarioById } from "./scenarios.ts";
import { SELF_TEST_SCRIPTS } from "./selftest-scripts.ts";
import { runTrial } from "./trial.ts";

const DAEMON_MAIN = fileURLToPath(new URL("../../src/daemon/main.ts", import.meta.url));
const DAEMON_ENTRY_URL = pathToFileURL(fileURLToPath(new URL("../../src/daemon/entry.ts", import.meta.url))).href;
const canSpawnWorkers = process.platform === "darwin" ? sandboxAllowsNestedSandbox() : osSandboxAvailable();
const useNestedDarwinDaemon = process.platform === "darwin" && !canSpawnWorkers;

const root = mkdtempSync(join(shortTmp(), "ah-eval-trial-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function daemonEntryForTrial(): string {
  if (!useNestedDarwinDaemon) return DAEMON_MAIN;
  const wrapper = join(root, "nested-darwin-daemon.ts");
  // macOS cannot nest sandbox-exec inside a Worker sandbox; strip only the inner sandbox wrapper for ROUTER here.
  writeFileSync(
    wrapper,
    [
      'import childProcess from "node:child_process";',
      'import { syncBuiltinESMExports } from "node:module";',
      'import { homedir } from "node:os";',
      `import { runDaemonProcess } from ${JSON.stringify(DAEMON_ENTRY_URL)};`,
      `const router = ${JSON.stringify(ROUTER)};`,
      "childProcess.spawn = new Proxy(childProcess.spawn, {",
      "  apply(target, receiver, args) {",
      "    const [command, argv, options] = args;",
      '    if (command === "/usr/bin/sandbox-exec" && Array.isArray(argv) && argv[0] === "-p" && argv[2] === router) {',
      "      return Reflect.apply(target, receiver, [router, argv.slice(3), options]);",
      "    }",
      "    return Reflect.apply(target, receiver, args);",
      "  },",
      "});",
      "syncBuiltinESMExports();",
      "await runDaemonProcess({ userHome: homedir() });",
      "",
    ].join("\n"),
  );
  return wrapper;
}

describe("eval trial quiescence", { timeout: EVAL_SCRIPTED_TRIAL_TIMEOUT_MS + 30_000 }, () => {
  it.skipIf(!canSpawnWorkers && !useNestedDarwinDaemon)(
    "waits through Worker setup and PM report respawn before ending s3a-tray even under a short quiet window",
    async () => {
      const scenario = scenarioById("s3a-tray");
      const result = await runTrial({
        scenario,
        version: { label: "repro", commit: "HEAD", daemonMain: daemonEntryForTrial() },
        pm: { mode: "scripted", script: SELF_TEST_SCRIPTS["s3a-tray"].positive },
        project: { kind: "synthetic" },
        workRoot: join(root, "work"),
        resultDir: join(root, "results", "s3a-tray-short-quiet"),
        timings: { trialMs: EVAL_SCRIPTED_TRIAL_TIMEOUT_MS, pollMs: 50, quietMs: 250 },
      });
      expect(result.envError).toBeNull();
      const kindOf = (id: string) => scenario.checks.find((d) => d.id === id)?.kind;
      expect(
        result.checks.filter((c) => (kindOf(c.id) === undefined ? c.status !== "pass" : kindOf(c.id) === "guard" ? c.status === "fail" : false)),
      ).toEqual([]);
      expect(result.metrics.toolCalls).toBe(4);
    },
  );
});
