// Invariant: selection stays bounded to direct, normalized-stem, vendor, and curated guard tests with zero transitive import traversal.
import { posix, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { LOCAL_GATE_MAX_FILES_PER_PR, LOCAL_GATE_TARGET_MAX_MS } from "../src/shared/limits.ts";
import { SELF_TEST_FILES } from "../test/eval/selftest-files.ts";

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

// Sandbox read/write policy sources whose cross-cutting suites share no file stem with them.
const SANDBOX_POLICY_SOURCES = [
  "src/shared/readonly-policy.ts",
  "src/shared/write-scope.ts",
  "src/daemon/launch.ts",
  "src/daemon/driver/data-dir-deny.ts",
  "src/daemon/driver/mcp-probe.ts",
  "src/daemon/driver/win32-sandbox.ts",
  "src/daemon/driver/write-scope.ts",
  "src/vendors/*/driver.ts",
  "src/vendors/*/launch.ts",
  "src/vendors/*/readonly*.ts",
  "src/vendors/_common/**/*.ts",
];

const SANDBOX_POLICY_SUITES = [
  "src/daemon/driver/mcp-probe-sandbox.test.ts",
  "src/daemon/driver/win32-readonly-boundary.test.ts",
  "src/daemon/memory/role-snapshot.test.ts",
  "src/vendors/codex/readonly-mcp-startup.acceptance.test.ts",
  "src/vendors/pi/driver.test.ts",
];

// The desktop and mobile checks and the registry they read.
const UI_GUARD_SOURCES = [
  "src/shared/ui-target.ts",
  "test/ast-guard.ts",
  "test/ui-area-css.ts",
  "test/ui-graph.ts",
  "test/ui-heading-guard.ts",
  "test/ui-legacy-guard.ts",
  "test/ui-module-uses.ts",
  "test/ui-settings-row-guard.ts",
  "test/ui-static-value.ts",
  "test/ui-view-guard.ts",
];

const GROUP_RECEIPT_SOURCES = [
  "src/daemon/handlers.ts", "src/daemon/ledger/group-receipt-fixture.ts",
  "src/daemon/ledger/{group-status,task-groups,notice-currency,pm-delivery,messages,turns,sessions}.ts",
  "src/daemon/ledger/workers/{lifecycle,lines,sandbox,worktree}.ts",
];

export const SCOPED_SOURCE_GUARDS: readonly ScopedSourceGuard[] = [
  { testFile: "src/daemon/ledger/group-receipt.test.ts", include: GROUP_RECEIPT_SOURCES },
  {
    testFile: "src/daemon/driver/base-driver.test.ts",
    include: [
      ...GROUP_RECEIPT_SOURCES,
      "src/daemon/daemon.ts", "src/daemon/driver/{batch-bookkeeping,driver-helpers}.ts",
      "src/daemon/ledger/handover.ts", "src/vendors/claude/driver.ts",
    ],
  },
  { testFile: "test/ui-view-guard.test.ts", include: UI_GUARD_SOURCES },
  { testFile: "scripts/ui-debt-check.test.ts", include: [...UI_GUARD_SOURCES, "test/ui-hig-guard.ts", "test/css-guard.ts"] },
  ...SANDBOX_POLICY_SUITES.map((testFile) => ({ testFile, include: SANDBOX_POLICY_SOURCES, exclude: ["**/*.test.ts"] })),
  { testFile: "src/daemon/driver/write-scope.test.ts", include: ["src/daemon/driver/data-dir-deny.ts"] },
  {
    testFile: "src/daemon/platform/win32.test.ts",
    include: ["src/**/*.ts", "src/**/*.tsx"],
    exclude: ["**/*.test.ts", "**/*.test.tsx"],
  },
  { testFile: "test/eval/fixtures.test.ts", include: ["test/eval/**"] },
  ...SELF_TEST_FILES.map((testFile) => ({ testFile, include: ["test/eval/selftest-suite.ts", "test/eval/selftest-files.ts"] })),
  {
    testFile: "src/web/components/status-icon-guard.test.ts",
    include: ["src/web/**/*.ts", "src/web/**/*.tsx"],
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
    include: ["src/web/components/GraphCanvas.tsx", "src/web/components/WorkStatusIcon.tsx"],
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
    include: ["src/web/next/**", "src/web/mobile/**", "src/web/styles.css", "src/web/ui/target.css", "src/web/components/**/*.tsx", "src/web/ui/**/*.tsx"],
    exclude: ["**/*.test.ts", "**/*.test.tsx"],
  },
  {
    testFile: "src/web/ui-contract.test.ts",
    include: [
      "AGENTS.md",
      "docs/ui-standard.md",
      "vite.config.ts",
      ...UI_GUARD_SOURCES,
      "test/ui-legacy-baseline.json",
      "src/web/**",
      "src/shared/ui-tokens.ts",
      "src/shared/ui-rules.ts",
      "test/css-guard.ts",
      "test/ui-hig-guard.ts",
      "apps/macos/MainWindowController.swift",
    ],
    exclude: ["**/*.test.ts", "**/*.test.tsx"],
  },
  {
    testFile: "src/web/motion.test.tsx",
    include: ["src/web/components/Conversation.tsx", "src/web/components/WorkerConversation.tsx"],
  },
  {
    testFile: "src/web/message-flow.test.tsx",
    include: [
      "src/web/components/Messages.tsx",
      "src/web/components/MessageList.tsx",
      "src/web/components/TurnProgress.tsx",
      "src/web/components/AgentStatus.tsx",
    ],
  },
  {
    testFile: "src/web/m2.test.tsx",
    include: [
      "src/web/components/Messages.tsx",
      "src/web/components/MemoryEditor.tsx",
      "src/web/memory-model.ts",
    ],
  },
  {
    testFile: "src/web/triggers.test.tsx",
    include: ["src/web/components/Messages.tsx", "src/web/components/TriggerGroup.tsx"],
  },
  {
    testFile: "src/web/messages-layout.test.tsx",
    include: ["src/web/components/Messages.tsx", "src/web/components/MessageList.tsx"],
  },
  {
    testFile: "src/web/message-list-virtual.test.tsx",
    include: [
      "src/web/components/Messages.tsx",
      "src/web/components/MessageList.tsx",
      "src/web/stick-scroll.ts",
      "src/web/useStickToBottom.ts",
      "src/web/useVirtualRows.ts",
    ],
  },
  {
    testFile: "src/web/turn-duration.test.tsx",
    include: ["src/web/components/Messages.tsx", "src/web/components/TurnProgress.tsx"],
  },
  {
    testFile: "src/web/stick-to-bottom.test.tsx",
    include: ["src/web/components/MessageList.tsx", "src/web/stick-scroll.ts", "src/web/useStickToBottom.ts", "src/web/useVirtualRows.ts"],
  },
  {
    testFile: "src/web/streaming-rendering.acceptance.test.tsx",
    include: ["src/web/stick-scroll.ts", "src/web/useStickToBottom.ts"],
  },
  {
    testFile: "src/web/router-workbench.test.tsx",
    include: ["src/web/stick-scroll.ts", "src/web/useStickToBottom.ts"],
  },
  {
    testFile: "src/web/layout-switch.test.tsx",
    include: [
      "src/web/components/RouterWorkbench.tsx",
      "src/web/components/RouterStream.tsx",
    ],
  },
  {
    testFile: "src/web/App.test.tsx",
    include: ["src/web/stick-scroll.ts", "src/web/useStickToBottom.ts", "src/web/useVirtualRows.ts"],
  },
  {
    testFile: "src/web/user-blocker.test.tsx",
    include: [
      "src/web/components/ActiveTab.tsx",
      "src/web/components/GraphCanvas.tsx",
      "src/web/components/UserBlockerCard.tsx",
    ],
  },
  {
    testFile: "src/web/ask.test.tsx",
    include: [
      "src/web/components/ActiveTab.tsx",
      "src/web/components/GraphCanvas.tsx",
      "src/web/components/AskCard.tsx",
      "src/web/components/GateDecisionCard.tsx",
    ],
  },
  {
    testFile: "src/web/task-graph-app.test.tsx",
    include: [
      "src/web/components/ActiveTab.tsx",
      "src/web/components/GraphCanvas.tsx",
      "src/web/components/GraphActions.tsx",
      "src/web/usePendingWorkerNavigation.ts",
    ],
  },
  {
    testFile: "src/web/work-panel.test.tsx",
    include: [
      "src/web/components/ActiveTab.tsx",
      "src/web/components/CompletedTab.tsx",
      "src/web/components/GraphCanvas.tsx",
      "src/web/components/GraphActions.tsx",
      "src/web/usePendingWorkerNavigation.ts",
    ],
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
    testFile: "src/daemon/store/manual-stops-migration.test.ts",
    include: ["migrations/**", "docs/architecture.md"],
  },
  {
    testFile: "src/shared/hub-manual.test.ts",
    include: ["src/shared/hub.ts", "src/shared/side-chat.ts"],
  },
  {
    testFile: "src/shared/shared.test.ts",
    include: ["src/shared/hub.ts"],
  },
  {
    testFile: "src/daemon/launch-fingerprint.test.ts",
    include: [
      "src/daemon/prompt.ts",
      "src/shared/hub.ts",
      "src/shared/hub-manual.ts",
      "src/shared/orchestration-skill.ts",
      "src/shared/task-graph-skill.ts",
      "src/shared/launch.ts",
      "src/shared/agent-seat.ts",
      "src/shared/side-chat.ts",
    ],
  },
  {
    testFile: "src/vendors/migration-snapshot.test.ts",
    include: [
      "src/daemon/prompt.ts",
      "src/shared/hub.ts",
      "src/shared/hub-manual.ts",
      "src/shared/side-chat.ts",
      "src/shared/agent-seat.ts",
      "src/shared/paths.ts",
      "src/shared/vendors.ts",
      "src/vendors/*/spec.ts",
    ],
  },
  {
    testFile: "src/daemon/task-graph-skill.test.ts",
    include: ["src/shared/orchestration-skill.ts", "src/shared/task-graph-skill.ts", "src/shared/hub.ts", "src/hub/registry.ts"],
  },
  {
    testFile: "src/web/settings-model.test.ts",
    include: ["src/web/ui/button.tsx"],
  },
  {
    testFile: "src/web/mobile/new-pm-dialog-mobile.test.tsx",
    include: ["src/web/ui/dialog.tsx"],
  },
  {
    testFile: "src/shared/memory-audit.test.ts",
    include: ["src/shared/memory-index-audit.ts"],
  },
  {
    testFile: "src/shared/memory-shared.test.ts",
    include: ["src/shared/memory-index-audit.ts", "src/shared/memory-audit.ts"],
  },
  {
    testFile: "src/web/selectors-cache.test.ts",
    include: ["src/shared/memory-index-audit.ts", "src/shared/memory-audit.ts"],
  },
  {
    testFile: "test/eval/checks.test.ts",
    include: ["src/shared/memory-index-audit.ts", "src/shared/memory-audit.ts"],
  },
  {
    testFile: "test/smoke/ledger-access.test.ts",
    include: ["test/smoke/**", "src/daemon/store/**"],
  },
  { testFile: "test/mock-llm/real-cli-e2e.test.ts", include: ["test/mock-llm/real-cli-fixture.ts"] },
  { testFile: "test/mock-llm/real-cli-worktree.test.ts", include: ["test/mock-llm/real-cli-fixture.ts"] },
  {
    testFile: "test/mock-llm/codex-schema-drift.acceptance.test.ts",
    include: ["test/mock-llm/**", "src/vendors/codex/**", ".github/workflows/nightly.yml"],
  },
  {
    testFile: "scripts/staged-lockfile.test.ts",
    include: ["pnpm-lock.yaml"],
  },
  {
    testFile: "scripts/test-related.test.ts",
    include: ["scripts/local-gate-select.ts"],
  },
  {
    testFile: "scripts/fast-local-gate.acceptance.test.ts",
    include: ["scripts/local-gate-select.ts", "scripts/local-gate-historical-paths.json"],
  },
];

export type SelectionReasonKind =
  | "changed-test"
  | "colocated-test"
  | "web-upper-test"
  | "vendor-test"
  | "scoped-guard"
  | "always-run-guard";

export interface StemTestMatch {
  readonly testFile: string;
  readonly kind: "colocated-test" | "web-upper-test";
}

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

const DEFAULT_BASE = "origin/main";
const CONFIG_TRIGGER = /(?:^|\/)(?:vitest(?:\.[^/]+)?\.config\.[cm]?[jt]s|vite(?:\.[^/]+)?\.config\.[cm]?[jt]s|tsconfig(?:\.[^/]+)?\.json)$/;
const CLI_WORKER_FLAG = /^--(maxWorkers|max-workers)(?:=|$)|^--no-file-parallelism$|^--(fileParallelism|file-parallelism)=false$|^--single-thread$/;
const POSITIVE_INT = /^[1-9]\d*$/;

export function toRepoPosixPath(filePath: string): string {
  return posix.normalize(filePath.replaceAll("\\", "/"));
}

export function normalizeTestStem(stem: string): string {
  return stem.toLowerCase().replace(/[-_]/g, "");
}

function indexStemTests(availableTestFiles: Iterable<string>): Map<string, Set<string>> {
  const index = new Map<string, Set<string>>();
  for (const path of availableTestFiles) {
    const file = toRepoPosixPath(path);
    const test = /^(.*)\.test\.tsx?$/.exec(posix.basename(file));
    if (!test) continue;
    const key = posix.dirname(file) + "/" + normalizeTestStem(test[1]!);
    const files = index.get(key);
    if (files) files.add(file);
    else index.set(key, new Set([file]));
  }
  return index;
}

export function matchStemTestFiles(
  changedFile: string,
  availableTestFiles: readonly string[],
): readonly StemTestMatch[] {
  return matchIndexedStemTests(changedFile, indexStemTests(availableTestFiles));
}

function matchIndexedStemTests(
  changedFile: string,
  index: ReadonlyMap<string, ReadonlySet<string>>,
): readonly StemTestMatch[] {
  const file = toRepoPosixPath(changedFile);
  const source = /^(.*)\.[cm]?[jt]sx?$/.exec(posix.basename(file));
  if (!source || source[1]!.endsWith(".test")) return [];

  const dir = posix.dirname(file);
  const stem = normalizeTestStem(source[1]!);
  const files = [...(index.get(dir + "/" + stem) ?? [])];
  if (dir.startsWith("src/web/")) files.push(...(index.get("src/web/" + stem) ?? []));
  return files.sort().map((testFile) => ({
    testFile,
    kind: posix.dirname(testFile) === dir ? "colocated-test" : "web-upper-test",
  }));
}

export async function loadVitestProjectSpecs(repoRoot: string, platform?: NodeJS.Platform): Promise<VitestProjectSpec[]> {
  const baseUrl = pathToFileURL(resolve(repoRoot, "vitest.config.ts")).href;
  let loaded: { default?: unknown };
  if (platform !== undefined && platform !== process.platform) {
    // Load vitest/config under the host platform first so native rolldown bindings resolve before swapping process.platform.
    await import("vitest/config");
    const desc = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { ...desc, value: platform });
    try {
      loaded = (await import(`${baseUrl}?platform=${platform}`)) as { default?: unknown };
    } finally {
      if (desc) Object.defineProperty(process, "platform", desc);
    }
  } else {
    loaded = (await import(baseUrl)) as { default?: unknown };
  }
  const rawConfig =
    typeof loaded.default === "function"
      ? await (loaded.default as (env: { command: string; mode: string }) => unknown)({ command: "serve", mode: "test" })
      : loaded.default;
  const testConfig = (rawConfig as { test?: { projects?: unknown[]; include?: string[]; exclude?: string[]; setupFiles?: string | string[] } } | undefined)?.test;
  if (!testConfig) throw new Error("vitest.config.ts did not export a test configuration");

  const normalizeList = (value: unknown): string[] | undefined => {
    if (typeof value === "string") return [toRepoPosixPath(value)];
    if (Array.isArray(value)) return value.filter((v): v is string => typeof v === "string").map(toRepoPosixPath);
    return undefined;
  };

  if (Array.isArray(testConfig.projects) && testConfig.projects.length > 0) {
    return testConfig.projects.map((entry, idx) => {
      const cfg = ((entry as { test?: Record<string, unknown> }).test ?? entry) as Record<string, unknown>;
      return {
        name: typeof cfg.name === "string" ? cfg.name : `project-${idx}`,
        include: normalizeList(cfg.include) ?? [],
        exclude: normalizeList(cfg.exclude),
        setupFiles: normalizeList(cfg.setupFiles),
      };
    });
  }

  return [
    {
      name: "default",
      include: normalizeList(testConfig.include) ?? ["**/*.test.{ts,tsx}"],
      exclude: normalizeList(testConfig.exclude),
      setupFiles: normalizeList(testConfig.setupFiles),
    },
  ];
}

function matches(file: string, scope: Pick<VitestProjectSpec, "include" | "exclude">): boolean {
  return scope.include.some((pattern) => posix.matchesGlob(file, pattern)) &&
    !scope.exclude?.some((pattern) => posix.matchesGlob(file, pattern));
}

export function selectFastLocalTests(input: SelectFastLocalTestsInput): FastLocalTestPlan {
  const available = new Set(input.allTestFiles.map(toRepoPosixPath).filter((file) => input.projects.some((p) => matches(file, p))));
  const stemTests = indexStemTests(available);
  const setup = new Set(input.projects.flatMap((project) => project.setupFiles ?? []));
  const reasons = new Map<string, SelectionReason[]>();
  const cloudFallbackNotes: string[] = [];

  function add(file: string, kind: SelectionReasonKind, triggerFile?: string): void {
    if (!available.has(file)) return;
    const entries = reasons.get(file) ?? [];
    entries.push({ kind, triggerFile });
    reasons.set(file, entries);
  }

  for (const file of new Set(input.changedFiles.map(toRepoPosixPath))) {
    add(file, "changed-test", file);
    for (const { testFile, kind } of matchIndexedStemTests(file, stemTests)) {
      add(testFile, kind, file);
    }
    const vendor = /^src\/vendors\/([^_/][^/]*)\//.exec(file)?.[1];
    if (vendor) add(`src/vendors/${vendor}/${vendor}.test.ts`, "vendor-test", file);
    for (const guard of input.scopedGuards ?? SCOPED_SOURCE_GUARDS) {
      if (matches(file, guard)) add(guard.testFile, "scoped-guard", file);
    }
    if (CONFIG_TRIGGER.test(file) || /(?:^|\/)(?:package\.json|pnpm-lock\.yaml)$/.test(file) || setup.has(file)) {
      cloudFallbackNotes.push(`${file}: cloud CI runs the full suite across four shards.`);
    }
  }
  for (const file of input.alwaysRunTests) add(file, "always-run-guard");
  return { testFiles: [...reasons.keys()].sort(), totalTestFiles: available.size, reasons, cloudFallbackNotes };
}

export function formatFastExplainLines(plan: FastLocalTestPlan): string[] {
  return plan.testFiles.map((file) => {
    const details = plan.reasons.get(file)?.map(({ kind, triggerFile }) => triggerFile ? `${kind} (${triggerFile})` : kind);
    return `  ${file}  [${details?.join(", ")}]`;
  });
}

export function resolveLocalConcurrency(input: LocalConcurrencyInput): LocalConcurrencyPlan {
  if (input.vitestArgs.some((arg) => CLI_WORKER_FLAG.test(arg))) {
    return { maxWorkers: undefined, source: "cli", extraArgs: [] };
  }

  const rawEnv = input.env[ENV_TEST_MAX_WORKERS];
  if (rawEnv !== undefined && rawEnv.trim() !== "") {
    const trimmed = rawEnv.trim();
    const parsed = POSITIVE_INT.test(trimmed) ? Number.parseInt(trimmed, 10) : Number.NaN;
    if (!Number.isSafeInteger(parsed) || parsed < 1) {
      throw new RangeError(
        `Invalid ${ENV_TEST_MAX_WORKERS}="${rawEnv}": expected a positive integer (for example ${ENV_TEST_MAX_WORKERS}=2)`,
      );
    }
    return { maxWorkers: parsed, source: "env", extraArgs: ["--maxWorkers", String(parsed)] };
  }

  const ci = input.env.CI?.trim().toLowerCase();
  if (ci !== undefined && ci !== "" && ci !== "0" && ci !== "false") {
    return { maxWorkers: undefined, source: "ci", extraArgs: [] };
  }

  const halfCpus = Math.floor(Math.max(1, input.cpuCount) / 2);
  const upper = Math.min(Math.max(1, input.maxWorkersCap), Math.max(1, input.testFileCount));
  const workers = Math.max(1, Math.min(halfCpus, upper));
  return { maxWorkers: workers, source: "local-default", extraArgs: ["--maxWorkers", String(workers)] };
}

export function parseTestRelatedArgs(argv: readonly string[], defaultBase: string = DEFAULT_BASE): ParsedTestRelatedArgs {
  let base = defaultBase;
  let dryRun = false;
  let explain = false;
  const vitestArgs: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--base") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) throw new Error("--base needs a git ref");
      base = next;
      i += 1;
    } else if (arg.startsWith("--base=")) {
      const val = arg.slice("--base=".length);
      if (!val) throw new Error("--base needs a git ref");
      base = val;
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--explain") {
      explain = true;
    } else {
      vitestArgs.push(arg);
    }
  }

  return { base, dryRun, explain, vitestArgs };
}

function median(values: number[]): number {
  values.sort((a, b) => a - b);
  const mid = Math.floor(values.length / 2);
  return values.length ? (values[mid]! + values[Math.floor((values.length - 1) / 2)]!) / 2 : 0;
}

export function evaluateGateBudget(samples: readonly GateSampleMeasurement[], options: GateBudgetOptions = {}): GateBudgetVerdict {
  const required = new Set<string>(options.requiredShas ?? BENCHMARK_HISTORICAL_PRS);
  const missing = new Set(required);
  const violations: string[] = [];
  for (const { sha, selectedFiles, wallMs } of samples) {
    if (!missing.delete(sha)) violations.push(`Unexpected or duplicate sample ${sha}`);
    if (!Number.isInteger(selectedFiles) || selectedFiles <= 0 || selectedFiles > (options.maxFilesPerSample ?? LOCAL_GATE_MAX_FILES_PER_PR)) {
      violations.push(`${sha}: ${selectedFiles} files outside budget`);
    }
    if (!Number.isFinite(wallMs) || wallMs <= 0 || wallMs > (options.maxWallMsPerSample ?? LOCAL_GATE_TARGET_MAX_MS)) {
      violations.push(`${sha}: ${wallMs} ms outside budget`);
    }
  }
  for (const sha of missing) violations.push(`Missing sample ${sha}`);
  const counts = samples.map((sample) => sample.selectedFiles);
  const times = samples.map((sample) => sample.wallMs);
  const medianFiles = median(counts);
  if (medianFiles > (options.maxMedianFiles ?? 45)) violations.push(`Median ${medianFiles} files exceeds budget`);
  return { ok: !violations.length, medianFiles, medianWallMs: median(times), maxFiles: Math.max(0, ...counts), maxWallMs: Math.max(0, ...times), violations };
}
