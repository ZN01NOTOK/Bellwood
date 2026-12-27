import { resolve } from "node:path";
import { defineConfig } from "vitest/config";
import { BaseSequencer, type TestSpecification } from "vitest/node";
import { fullRunGuard } from "./scripts/full-run-guard.ts";
import { SELF_TEST_FILES } from "./test/eval/selftest-files.ts";

class UbuntuShardSequencer extends BaseSequencer {
  override async sort(files: TestSpecification[]) {
    const sorted = await super.sort(files);
    if (!this.ctx.config.shard) return sorted;
    const first = new Set(SELF_TEST_FILES.map((file) => resolve(this.ctx.config.root, file)));
    return sorted.sort((a, b) => Number(first.has(b.moduleId)) - Number(first.has(a.moduleId)));
  }
}

// Kept local so editing src/shared/limits.ts does not invalidate Vitest's config and rerun the entire suite.
const TEST_TIMEOUT_MS = 20_000;
const timeouts = { testTimeout: TEST_TIMEOUT_MS, hookTimeout: TEST_TIMEOUT_MS };

export default defineConfig({
  plugins: [fullRunGuard()],
  test: {
    sequence: process.platform === "linux" && process.env.BELLWOOD_UBUNTU_FULL_SHARD === "1"
      ? { sequencer: UbuntuShardSequencer }
      : undefined,
    projects: [
      {
        test: {
          name: "node",
          ...timeouts,
          environment: "node",
          setupFiles: ["test/clean-env.ts", "test/spawn-guard.ts"],
          include: [
            "src/*.test.ts",
            "src/shared/**/*.test.ts",
            "src/vendors/**/*.test.ts",
            "src/daemon/**/*.test.ts",
            "src/hub/**/*.test.ts",
            "src/feishu/**/*.test.ts",
            "src/relay/**/*.test.ts",
            "src/mesh/**/*.test.ts",
            "scripts/**/*.test.ts",
            "test/**/*.test.ts",
          ],
          exclude: [
            "**/node_modules/**",
            "src/relay/cloudflare/**",
            ...(process.platform === "win32"
              ? [
                  "test/eval/isolation.test.ts",
                  "test/eval/cli.test.ts",
                  ...SELF_TEST_FILES,
                  "test/eval/fakes.test.ts",
                ]
              : []),
          ],
        },
      },
      {
        test: {
          name: "cloudflare",
          ...timeouts,
          environment: "node",
          setupFiles: ["test/clean-env.ts"],
          include: ["src/relay/cloudflare/**/*.test.ts"],
        },
      },
      {
        test: {
          name: "web",
          ...timeouts,
          environment: "jsdom",
          include: ["src/web/**/*.test.{ts,tsx}"],
          setupFiles: ["src/web/test-setup.ts"],
        },
      },
    ],
  },
});
