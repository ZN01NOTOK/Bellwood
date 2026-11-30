// Invariant: all paths accepted or returned are repo-relative POSIX paths, and local selection stays bounded to direct tests plus lightweight guards while cloud 4-shard CI owns full-suite coverage.

export const ENV_TEST_MAX_WORKERS = "BELLWOOD_TEST_MAX_WORKERS";

export const BENCHMARK_HISTORICAL_PRS = [
  "88d616f1",
  "5cb98a8c",
  "df3e0e83",
  "b8f11057",
  "45318818",
  "fca449c2",
  "1bd1d2a3",
  "33fb616e",
  "40624c8a",
  "4a3fdac6",
  "cfa37dfa",
  "7d635bb8",
] as const;

export interface VitestProjectSpec {
  readonly name: string;
  readonly include: readonly string[];
  readonly exclude?: readonly string[];
  readonly setupFiles?: readonly string[];
}

export interface ScopedSourceGuard {
  readonly testFile: string;
  readonly include: readonly string[];
  readonly exclude?: readonly string[];
}

export const SCOPED_SOURCE_GUARDS: readonly ScopedSourceGuard[] = [
  {
    testFile: "src/daemon/platform/win32.test.ts",
    include: ["src/**/*.ts", "src/**/*.tsx"],
    exclude: ["**/*.test.ts", "**/*.test.tsx"],
  },
  {
    testFile: "src/web/card-corners.test.tsx",
    include: ["src/web/**/*.ts", "src/web/**/*.tsx"],
    exclude: ["**/*.test.ts", "**/*.test.tsx"],
  },
  {
    testFile: "src/web/info-style.test.tsx",
    include: ["src/web/**/*.tsx"],
    exclude: ["**/*.test.tsx"],
  },
  {
    testFile: "src/web/lib/palette.test.ts",
    include: ["src/web/**/*.tsx"],
    exclude: ["**/*.test.tsx"],
  },
  {
    testFile: "src/web/ui/icons.test.ts",
    include: ["src/web/**/*.ts", "src/web/**/*.tsx"],
    exclude: ["**/*.test.ts", "**/*.test.tsx"],
  },
  {
    testFile: "src/web/ui-scale.test.tsx",
    include: ["src/web/components/**/*.tsx", "src/web/ui/**/*.tsx"],
    exclude: ["**/*.test.tsx"],
  },
  {
    testFile: "src/web/ui/ui-standard.test.tsx",
    include: ["src/web/components/**/*.tsx", "src/web/ui/**/*.tsx", "src/web/main.tsx"],
    exclude: ["**/*.test.tsx"],
  },
  {
    testFile: "src/web/motion.test.tsx",
    include: ["src/web/components/Conversation.tsx", "src/web/components/WorkerConversation.tsx"],
  },
  {
    testFile: "src/web/charts.test.tsx",
    include: [
      "src/web/components/Markdown.tsx",
      "src/web/components/CodeBlock.tsx",
      "src/web/components/ChartBlock.tsx",
      "src/web/charts/registry.ts",
      "src/web/charts/cache.ts",
      "src/web/charts/remark-chart-blocks.ts",
      "src/web/charts/theme.ts",
    ],
  },
  {
    testFile: "src/daemon/store/migrate.test.ts",
    include: ["migrations/**"],
  },
  {
    testFile: "scripts/staged-lockfile.test.ts",
    include: ["pnpm-lock.yaml"],
  },
];

export type SelectionReasonKind = "changed-test" | "colocated-test" | "vendor-test" | "scoped-guard" | "always-run-guard";

export interface SelectionReason {
  readonly kind: SelectionReasonKind;
  readonly triggerFile?: string;
}

export interface SelectFastLocalTestsInput {
  readonly changedFiles: readonly string[];
  readonly allTestFiles: readonly string[];
  readonly projects: readonly VitestProjectSpec[];
  readonly alwaysRunTests: readonly string[];
  readonly scopedGuards?: readonly ScopedSourceGuard[];
  readonly platform?: NodeJS.Platform;
}

export interface FastLocalTestPlan {
  readonly testFiles: readonly string[];
  readonly totalTestFiles: number;
  readonly reasons: ReadonlyMap<string, readonly SelectionReason[]>;
  readonly cloudFallbackNotes: readonly string[];
}

export interface LocalConcurrencyInput {
  readonly vitestArgs: readonly string[];
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly cpuCount: number;
  readonly testFileCount: number;
  readonly maxWorkersCap: number;
}

export interface LocalConcurrencyPlan {
  readonly maxWorkers: number | undefined;
  readonly source: "cli" | "env" | "ci" | "local-default";
  readonly extraArgs: readonly string[];
}

export interface ParsedTestRelatedArgs {
  readonly base: string;
  readonly dryRun: boolean;
  readonly explain: boolean;
  readonly vitestArgs: readonly string[];
}

export interface GateSampleMeasurement {
  readonly sha: string;
  readonly selectedFiles: number;
  readonly wallMs: number;
}

export interface GateBudgetOptions {
  readonly requiredShas?: readonly string[];
  readonly maxFilesPerSample?: number;
  readonly maxMedianFiles?: number;
  readonly maxWallMsPerSample?: number;
}

export interface GateBudgetVerdict {
  readonly ok: boolean;
  readonly medianFiles: number;
  readonly maxFiles: number;
  readonly medianWallMs: number;
  readonly maxWallMs: number;
  readonly violations: readonly string[];
}

/**
 * Precondition: filePath is a repo-relative path using POSIX or Windows separators.
 * Postcondition: returns the normalized repo-relative POSIX path without a leading "./".
 */
export function toRepoPosixPath(_filePath: string): string {
  throw new Error("Not implemented");
}

/**
 * Precondition: repoRoot contains a valid vitest.config.ts.
 * Postcondition: returns Vitest project specs evaluated for `platform` (default process.platform) with normalized POSIX patterns.
 */
export async function loadVitestProjectSpecs(_repoRoot: string, _platform?: NodeJS.Platform): Promise<VitestProjectSpec[]> {
  throw new Error("Not implemented");
}

/**
 * Precondition: input paths are repo-relative paths and projects define active Vitest include/exclude globs.
 * Postcondition: selects only existing platform-eligible changed tests, co-located tests, vendor folder tests, matching scoped guards, and always-run guards without transitive graph expansion or local full-suite sweeps, and records cloudFallbackNotes when config, manifest, lockfile, or setupFiles paths changed.
 */
export function selectFastLocalTests(_input: SelectFastLocalTestsInput): FastLocalTestPlan {
  throw new Error("Not implemented");
}

/**
 * Precondition: plan was produced by selectFastLocalTests.
 * Postcondition: returns one formatted diagnostic line per selected test file naming its selection reasons.
 */
export function formatFastExplainLines(_plan: FastLocalTestPlan): string[] {
  throw new Error("Not implemented");
}

/**
 * Precondition: cpuCount and maxWorkersCap are positive numbers and testFileCount is non-negative.
 * Postcondition: returns the Vitest concurrency plan honoring CLI flags > BELLWOOD_TEST_MAX_WORKERS > CI > local-default cap.
 * Throws RangeError when BELLWOOD_TEST_MAX_WORKERS is set to a non-empty value that is not a positive integer.
 */
export function resolveLocalConcurrency(_input: LocalConcurrencyInput): LocalConcurrencyPlan {
  throw new Error("Not implemented");
}

/**
 * Precondition: argv contains CLI arguments passed to scripts/test-related.ts.
 * Postcondition: extracts --base, --dry-run, and --explain while preserving all other arguments for Vitest.
 * Throws Error when --base is given without a git ref.
 */
export function parseTestRelatedArgs(_argv: readonly string[], _defaultBase?: string): ParsedTestRelatedArgs {
  throw new Error("Not implemented");
}

/**
 * Precondition: measurements contains real PR sample counts and wall-clock durations in milliseconds.
 * Postcondition: computes median and worst-case file counts and durations, returning ok=true only when every required historical PR SHA is present and every bound holds.
 */
export function evaluateGateBudget(_measurements: readonly GateSampleMeasurement[], _options?: GateBudgetOptions): GateBudgetVerdict {
  throw new Error("Not implemented");
}
