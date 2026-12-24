import { defineConfig } from "vitest/config";
import { fullRunGuard } from "./scripts/full-run-guard.ts";

// Kept local so editing src/shared/limits.ts does not invalidate Vitest's config and rerun the entire suite.
const TEST_TIMEOUT_MS = 20_000;
const timeouts = { testTimeout: TEST_TIMEOUT_MS, hookTimeout: TEST_TIMEOUT_MS };

export default defineConfig({
  plugins: [fullRunGuard()],
  test: {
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
                  "test/eval/selftest.test.ts",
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
