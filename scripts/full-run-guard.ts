import { writeSync } from "node:fs";
import { basename } from "node:path";
import type { Plugin } from "vite";

export const ENV_ALLOW_FULL_TEST_RUN = "BELLWOOD_ALLOW_FULL_TEST_RUN";

export const FULL_RUN_BLOCKED_MESSAGE = `Blocked: this command would run the whole test suite on this computer.
Run the tests for your changes: pnpm test:related
Run specific tests by file or directory: pnpm exec vitest run <path>
Only if the user has approved a full run, set the environment variable ${ENV_ALLOW_FULL_TEST_RUN}=1.
`;

function enabled(value: string | undefined): boolean {
  return !["", "0", "false"].includes(value?.trim().toLowerCase() ?? "");
}

export async function isBlockedFullRun(argv: readonly string[], env: NodeJS.ProcessEnv): Promise<boolean> {
  // Editor integrations and scripts load the config from their own entry point and choose their own files.
  if (!/^vitest(\.mjs)?$/.test(basename(argv[1] ?? ""))) return false;
  if (enabled(env.CI) || enabled(env[ENV_ALLOW_FULL_TEST_RUN])) return false;

  // Vitest's own parser knows which options consume the next argument, so an option value is never mistaken for a path.
  const { createCLI } = await import("vitest/node");
  const cli = createCLI();
  const { args, options } = cli.parse([...argv], { run: false });
  // The parser clears the matched command when it only prints help or the version, which a subcommand ignores for `--version`.
  if (!cli.matchedCommand || cli.matchedCommandName === "list") return false;
  const skipsTests = options.listTags || options.clearCache || options.mergeReports || (options.standalone && args.length === 0);
  // `doctor` ignores these options and measures the suite repeatedly.
  if (skipsTests && cli.matchedCommandName !== "doctor") return false;
  // An empty filter matches every file, even next to a real path.
  return args.length === 0 || args.includes("");
}

/** Runs as a plugin hook so that code importing the config only to read it never triggers the guard. */
export function fullRunGuard(): Plugin {
  return {
    name: "bellwood:full-run-guard",
    async config() {
      if (!(await isBlockedFullRun(process.argv, process.env))) return;
      writeSync(process.stderr.fd, FULL_RUN_BLOCKED_MESSAGE);
      process.exit(1);
    },
  };
}
