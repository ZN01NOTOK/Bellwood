import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ENV_ALLOW_FULL_TEST_RUN, FULL_RUN_BLOCKED_MESSAGE, isBlockedFullRun } from "./full-run-guard.ts";
import { loadVitestProjectSpecs } from "./local-gate-select.ts";
import { REPO_ROOT } from "./stage-runtime-common.ts";

const VITEST = join(REPO_ROOT, "node_modules", "vitest", "vitest.mjs");
const blocked = (args: readonly string[], env: NodeJS.ProcessEnv = {}, entry = VITEST) =>
  isBlockedFullRun([process.execPath, entry, ...args], env);

afterEach(() => vi.restoreAllMocks());

describe("local full test run guard", () => {
  it.each([
    ["run"],
    ["run --reporter=dot"],
    ["run --maxWorkers=3 --reporter=dot"],
    ["run --maxWorkers 3 --reporter dot"],
    ["run --project=node"],
    ["run --project node"],
    ["run --shard=1/4"],
    ["run --shard 1/4"],
    ["run -t retries"],
    ["run --dir src/hub"],
    ["run --changed"],
    ["run -- src/hub/cli.test.ts"],
    ["related"],
    [""],
    ["--run"],
    ["watch"],
    ["dev"],
    ["--watch --project=web"],
    ["run --version"],
    ["watch --version"],
    ["run --standalone=false"],
    ["doctor --listTags"],
    ["doctor --clearCache"],
    ["doctor --mergeReports"],
    ["doctor --standalone"],
  ])("blocks `vitest %s`", async (command) => {
    expect(await blocked(command.split(" ").filter(Boolean))).toBe(true);
  });

  it.each([
    [["run", ""]],
    [["run", "scripts/lint.test.ts", ""]],
    [["run", "", "scripts/lint.test.ts"]],
    [["scripts/lint.test.ts", ""]],
    [["", ""]],
    [["watch", "", "--standalone"]],
  ])("blocks an empty path, which matches every file: %j", async (args) => {
    expect(await blocked(args)).toBe(true);
  });

  it("allows a leading empty argument without a subcommand, which Vitest drops", async () => {
    expect(await blocked(["", "scripts/lint.test.ts"])).toBe(false);
  });

  it.each([
    ["run src/hub/cli.test.ts"],
    ["run src/hub"],
    ["run --project node -t retries src/hub/cli.test.ts"],
    ["run --passWithNoTests --maxWorkers 4 --reporter=dot scripts/lint.test.ts src/hub/cli.test.ts"],
    ["src/hub/cli.test.ts"],
    ["watch src/hub"],
    ["related src/hub/cli.ts"],
    ["list"],
    ["list --project=node"],
    ["--project=node list"],
    ["run --listTags"],
    ["run --clearCache"],
    ["run --mergeReports"],
    ["run --version src/hub/cli.test.ts"],
    ["--standalone"],
    ["watch --standalone"],
  ])("allows `vitest %s`", async (command) => {
    expect(await blocked(command.split(" "))).toBe(false);
  });

  it.each(["--version", "--help", "run --help", "doctor --help"])("allows `vitest %s`, which only prints", async (command) => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    expect(await blocked(command.split(" "))).toBe(false);
  });

  it.each(["CI", ENV_ALLOW_FULL_TEST_RUN])("allows a full run only while %s is enabled", async (name) => {
    expect(await blocked(["run"], { [name]: "true" })).toBe(false);
    expect(await blocked(["run"], { [name]: "1" })).toBe(false);
    for (const off of ["", "0", "false"]) expect(await blocked(["run"], { [name]: off })).toBe(true);
  });

  it.each([join(REPO_ROOT, "scripts", "test-related.ts"), join(REPO_ROOT, "node_modules", "vitest", "dist", "workers", "forks.js")])(
    "ignores config loads from %s",
    async (entry) => {
      expect(await blocked([], {}, entry)).toBe(false);
    },
  );

  it("does not run when code only reads the config", async () => {
    const exit = vi.spyOn(process, "exit");
    const argv = process.argv;
    process.argv = [process.execPath, VITEST, "run"];
    try {
      expect((await loadVitestProjectSpecs(REPO_ROOT)).map((project) => project.name)).toEqual(["node", "cloudflare", "web"]);
    } finally {
      process.argv = argv;
    }
    expect(exit).not.toHaveBeenCalled();
  });

  it("stops the real CLI before any test starts", () => {
    // The name filter matches nothing, so a broken guard fails this test without running the suite.
    const run = spawnSync(process.execPath, [VITEST, "run", "--project=cloudflare", "-t", "no test has this name"], {
      cwd: REPO_ROOT,
      env: { ...process.env, CI: "", [ENV_ALLOW_FULL_TEST_RUN]: "" },
      encoding: "utf8",
    });
    expect(run.status).toBe(1);
    expect(run.stderr).toBe(FULL_RUN_BLOCKED_MESSAGE);
    expect(run.stdout).toBe("");
  });
});
