import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { isTransientGhError } from "./gh-transient.ts";
import { REVIEW_STATUS_CONTEXT } from "./review-stamp-gate.ts";
import { REPO_ROOT } from "./stage-runtime-common.ts";
import {
  DEFAULT_POLL_INTERVAL_SECONDS,
  DEFAULT_STARTUP_GRACE_SECONDS,
  DEFAULT_TIMEOUT_SECONDS,
  MAX_TRANSIENT_QUERY_ERRORS,
  REQUIRED_MAIN_CHECKS,
  classifyGhQueryError,
  classifyRollupItem,
  deduplicateRollup,
  evaluatePullRequest,
  parseWaitChecksArgs,
  waitForChecks,
  type CheckRunRollup,
  type PullRequestSnapshot,
  type StatusContextRollup,
  type WaitChecksDeps,
  type WaitChecksOptions,
} from "./wait-checks.ts";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const SMOKE = "verify-smoke (ubuntu)";

function checkRun(name: string, status: string, conclusion: string | null, extra: Partial<CheckRunRollup> = {}): CheckRunRollup {
  return {
    __typename: "CheckRun",
    name,
    status,
    conclusion,
    workflowName: name === "review-stamp gate" ? "review-stamp" : "check",
    detailsUrl: `https://github.com/acme/repo/runs/${encodeURIComponent(name)}`,
    startedAt: "2026-11-23T02:00:00Z",
    ...extra,
  };
}

function statusCtx(context: string, state: string, extra: Partial<StatusContextRollup> = {}): StatusContextRollup {
  return {
    __typename: "StatusContext",
    context,
    state,
    targetUrl: `https://github.com/acme/repo/statuses/${encodeURIComponent(context)}`,
    startedAt: "2026-11-23T02:00:05Z",
    ...extra,
  };
}

function mainRequiredGreen(): CheckRunRollup[] {
  return [
    checkRun("check (ubuntu 1/4)", "COMPLETED", "SUCCESS"),
    checkRun("check (ubuntu 2/4)", "COMPLETED", "SUCCESS"),
    checkRun("check (ubuntu 3/4)", "COMPLETED", "SUCCESS"),
    checkRun("check (ubuntu 4/4)", "COMPLETED", "SUCCESS"),
    checkRun(SMOKE, "COMPLETED", "SUCCESS"),
    checkRun("review-stamp gate", "COMPLETED", "SUCCESS"),
    checkRun("migration-claims", "COMPLETED", "SUCCESS"),
  ];
}

function withoutSmoke(): CheckRunRollup[] {
  return mainRequiredGreen().filter((run) => run.name !== SMOKE);
}

function makePr(overrides: Partial<PullRequestSnapshot> = {}): PullRequestSnapshot {
  return {
    number: 418,
    url: "https://github.com/acme/repo/pull/418",
    state: "OPEN",
    isDraft: false,
    baseRefName: "main",
    headRefName: "feature/test",
    headRefOid: SHA_A,
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    statusCheckRollup: [...mainRequiredGreen(), statusCtx(REVIEW_STATUS_CONTEXT, "SUCCESS")],
    ...overrides,
  };
}

function defaultOpts(overrides: Partial<WaitChecksOptions> = {}): WaitChecksOptions {
  return {
    prRef: "418",
    intervalSeconds: DEFAULT_POLL_INTERVAL_SECONDS,
    timeoutSeconds: DEFAULT_TIMEOUT_SECONDS,
    startupGraceSeconds: DEFAULT_STARTUP_GRACE_SECONDS,
    once: false,
    ...overrides,
  };
}

function fakeHarness(
  responses: Array<{ kind: "ok"; pr: PullRequestSnapshot } | { kind: "failed"; code: number | string | null; stderr: string; timedOut?: boolean; missing?: boolean }>,
  localHead: string | null = SHA_A,
) {
  let nowMs = 0;
  let idx = 0;
  const logs: string[] = [];
  const errors: string[] = [];
  const sleeps: number[] = [];

  const deps: WaitChecksDeps = {
    cwd: "/repo",
    readLocalHead: () => localHead,
    now: () => nowMs,
    sleep: async (ms) => {
      sleeps.push(ms);
      nowMs += ms;
    },
    log: (line) => logs.push(line),
    error: (line) => errors.push(line),
    queryPr: async () => {
      const item = responses[Math.min(idx, responses.length - 1)]!;
      idx += 1;
      if (item.kind === "ok") return { kind: "ok", stdout: JSON.stringify(item.pr) };
      return { kind: "failed", code: item.code, stderr: item.stderr, timedOut: Boolean(item.timedOut), missing: Boolean(item.missing) };
    },
  };

  return { deps, logs, errors, sleeps, calls: () => idx };
}

describe("parseWaitChecksArgs", () => {
  it("parses optional PR ref, polling flags, --once, and --help", () => {
    expect(parseWaitChecksArgs(["--help"])).toEqual({ help: true });
    expect(parseWaitChecksArgs(["--", "418", "--interval=5", "--timeout", "120", "--startup-grace", "30", "--once"])).toEqual({
      help: false,
      options: { prRef: "418", intervalSeconds: 5, timeoutSeconds: 120, startupGraceSeconds: 30, once: true },
    });
    expect(parseWaitChecksArgs([])).toEqual({
      help: false,
      options: {
        prRef: null,
        intervalSeconds: DEFAULT_POLL_INTERVAL_SECONDS,
        timeoutSeconds: DEFAULT_TIMEOUT_SECONDS,
        startupGraceSeconds: DEFAULT_STARTUP_GRACE_SECONDS,
        once: false,
      },
    });
  });

  it("rejects invalid flags or non-positive numbers", () => {
    expect(() => parseWaitChecksArgs(["--interval", "0"])).toThrow(/positive integer/);
    expect(() => parseWaitChecksArgs(["--bogus"])).toThrow(/Unknown flag/);
    expect(() => parseWaitChecksArgs(["1", "2"])).toThrow(/Unexpected extra argument/);
  });
});

describe("workflow consistency", () => {
  it("keeps REQUIRED_MAIN_CHECKS aligned with the shards, smoke, review stamp, and migration claim jobs", () => {
    const checkWf = parseYaml(readFileSync(join(REPO_ROOT, ".github/workflows/check.yml"), "utf8")) as {
      name: string;
      jobs: {
        check: { name: string; strategy: { matrix: { shard: string[] } } };
        "verify-smoke": { name: string };
        "migration-claims": { name: string };
      };
    };
    const stampWf = parseYaml(readFileSync(join(REPO_ROOT, ".github/workflows/review-stamp.yml"), "utf8")) as {
      name: string;
      jobs: { gate: { name: string } };
    };
    const expected = [
      ...checkWf.jobs.check.strategy.matrix.shard.map((s) => checkWf.jobs.check.name.replace("${{ matrix.shard }}", s)),
      checkWf.jobs["verify-smoke"].name,
      stampWf.jobs.gate.name,
      checkWf.jobs["migration-claims"].name,
    ];
    expect(REQUIRED_MAIN_CHECKS).toEqual(expected);
    expect(mainRequiredGreen().map((run) => run.workflowName)).toEqual(
      expected.map((name) => name === stampWf.jobs.gate.name ? stampWf.name : checkWf.name),
    );
  });
});

describe("classifyRollupItem & deduplicateRollup", () => {
  it("exempts pending/expected bellwood/review while failing on error/failure and waiting on other pending contexts", () => {
    expect(classifyRollupItem(statusCtx(REVIEW_STATUS_CONTEXT, "PENDING")).bucket).toBe("exempt");
    expect(classifyRollupItem(statusCtx(REVIEW_STATUS_CONTEXT, "EXPECTED")).bucket).toBe("exempt");
    expect(classifyRollupItem(statusCtx(REVIEW_STATUS_CONTEXT, "SUCCESS")).bucket).toBe("pass");
    expect(classifyRollupItem(statusCtx(REVIEW_STATUS_CONTEXT, "FAILURE")).bucket).toBe("fail");
    expect(classifyRollupItem(statusCtx(REVIEW_STATUS_CONTEXT, "ERROR")).bucket).toBe("fail");
    expect(classifyRollupItem(statusCtx("ci/other", "PENDING")).bucket).toBe("wait");
  });

  it("keeps the latest rollup entry when the same check or context appears twice", () => {
    const items = deduplicateRollup([
      checkRun("check (ubuntu 1/4)", "COMPLETED", "CANCELLED", { startedAt: "2026-11-23T01:00:00Z" }),
      checkRun("check (ubuntu 1/4)", "COMPLETED", "SUCCESS", { startedAt: "2026-11-23T02:00:00Z" }),
      statusCtx(REVIEW_STATUS_CONTEXT, "PENDING", { startedAt: "2026-11-23T01:00:00Z" }),
      statusCtx(REVIEW_STATUS_CONTEXT, "SUCCESS", { startedAt: "2026-11-23T02:00:00Z" }),
    ]);
    expect(items).toHaveLength(2);
    expect(items.every((item) => classifyRollupItem(item).bucket === "pass")).toBe(true);
  });
});

describe("evaluatePullRequest", () => {
  const baseCtx = { elapsedMs: 0, startupGraceMs: 90_000, explicitPrArg: true, localHead: null };

  it("passes immediately when CI checks are green and only bellwood/review is pending", () => {
    const pr = makePr({
      isDraft: true,
      mergeStateStatus: "BLOCKED",
      statusCheckRollup: [...mainRequiredGreen(), statusCtx(REVIEW_STATUS_CONTEXT, "PENDING")],
    });
    const verdict = evaluatePullRequest(pr, baseCtx);
    expect(verdict.kind).toBe("pass");
    if (verdict.kind === "pass") {
      expect(verdict.passed.map((check) => check.name)).toEqual(REQUIRED_MAIN_CHECKS);
      expect(verdict.exempt.map((e) => e.name)).toEqual([REVIEW_STATUS_CONTEXT]);
      expect(verdict.message).toContain("bellwood/review");
    }
  });

  describe.each(mainRequiredGreen().map((run) => run.name))("required job %s", (name) => {
    it.each(["SKIPPED", "NEUTRAL", "FAILURE"])("rejects %s on open main PRs", (conclusion) => {
      const runs = mainRequiredGreen().map((run) => run.name === name ? { ...run, conclusion } : run);
      const verdict = evaluatePullRequest(makePr({ statusCheckRollup: runs }), baseCtx);
      expect(verdict, conclusion).toMatchObject({
        kind: "fail", reason: "checks-failed", failed: [{ name, detail: conclusion }], missingRequired: [],
      });
    });
  });

  it("waits only through startup grace when smoke alone is missing", () => {
    const pr = makePr({ statusCheckRollup: withoutSmoke() });
    expect(evaluatePullRequest(pr, baseCtx)).toMatchObject({ kind: "wait", reason: "startup-grace", missingRequired: [SMOKE] });
    expect(evaluatePullRequest(pr, { ...baseCtx, elapsedMs: baseCtx.startupGraceMs })).toMatchObject({
      kind: "fail", reason: "missing-required-checks", missingRequired: [SMOKE],
    });
  });

  it.each([statusCtx(SMOKE, "SUCCESS"), checkRun(SMOKE, "COMPLETED", "SUCCESS", { workflowName: "other" })])(
    "does not substitute a same-name $__typename for missing smoke",
    (item) => {
      const pr = makePr({ statusCheckRollup: [...withoutSmoke(), item] });
      expect(evaluatePullRequest(pr, baseCtx)).toMatchObject({ kind: "wait", reason: "startup-grace", missingRequired: [SMOKE] });
    },
  );

  it("keeps optional skipped and neutral jobs non-blocking even when names overlap", () => {
    const pr = makePr({
      statusCheckRollup: [
        ...mainRequiredGreen(),
        checkRun(SMOKE, "COMPLETED", "SKIPPED", { workflowName: "other" }),
        checkRun("optional", "COMPLETED", "NEUTRAL"),
      ],
    });
    expect(evaluatePullRequest(pr, baseCtx)).toMatchObject({ kind: "pass", skipped: [{ name: SMOKE }] });
  });

  it.each([
    ["SKIPPED", "SUCCESS", "pass"],
    ["SUCCESS", "SKIPPED", "fail"],
  ])("ignores an older %s when the latest smoke result is %s", (old, current, kind) => {
    const pr = makePr({
      statusCheckRollup: [
        ...withoutSmoke(),
        checkRun(SMOKE, "COMPLETED", current),
        checkRun(SMOKE, "COMPLETED", old, { startedAt: "2026-11-23T01:00:00Z" }),
      ],
    });
    expect(evaluatePullRequest(pr, baseCtx).kind).toBe(kind);
  });

  it.each([{ state: "MERGED" }, { baseRefName: "feature/stack-base" }])("keeps main requirements out of %o", (overrides) => {
    const pr = makePr({ ...overrides, statusCheckRollup: [checkRun(SMOKE, "COMPLETED", "SKIPPED")] });
    expect(evaluatePullRequest(pr, baseCtx).kind).toBe("pass");
  });

  it("treats SKIPPED check runs as non-blocking and passes on merged green PRs", () => {
    const pr = makePr({
      state: "MERGED",
      mergeable: "UNKNOWN",
      mergeStateStatus: "UNKNOWN",
      statusCheckRollup: [
        ...mainRequiredGreen(),
        checkRun("deploy staging & smoke", "COMPLETED", "SKIPPED"),
        statusCtx(REVIEW_STATUS_CONTEXT, "SUCCESS"),
      ],
    });
    const verdict = evaluatePullRequest(pr, baseCtx);
    expect(verdict.kind).toBe("pass");
    if (verdict.kind === "pass") {
      expect(verdict.skipped).toHaveLength(1);
    }
  });

  it("fails immediately on merge conflicts even when review-stamp gate passed and bellwood/review is pending", () => {
    const pr = makePr({
      number: 407,
      mergeable: "CONFLICTING",
      mergeStateStatus: "DIRTY",
      statusCheckRollup: [checkRun("review-stamp gate", "COMPLETED", "SUCCESS"), statusCtx(REVIEW_STATUS_CONTEXT, "PENDING")],
    });
    const verdict = evaluatePullRequest(pr, baseCtx);
    expect(verdict.kind).toBe("fail");
    if (verdict.kind === "fail") {
      expect(verdict.reason).toBe("conflict");
      expect(verdict.nextStep).toContain("origin/main");
      expect(verdict.nextStep).toContain("docs/review-and-merge.md#local-verification");
      expect(verdict.nextStep).not.toContain("pnpm lint");
    }
  });

  it("fails immediately on any failed check even while other checks are still running", () => {
    const pr = makePr({
      statusCheckRollup: [
        checkRun("check (ubuntu 1/4)", "COMPLETED", "FAILURE"),
        checkRun("check (ubuntu 2/4)", "IN_PROGRESS", null),
        checkRun("check (ubuntu 3/4)", "COMPLETED", "SUCCESS"),
        checkRun("check (ubuntu 4/4)", "COMPLETED", "SUCCESS"),
        checkRun("review-stamp gate", "COMPLETED", "SUCCESS"),
        checkRun("migration-claims", "COMPLETED", "SUCCESS"),
      ],
    });
    const verdict = evaluatePullRequest(pr, baseCtx);
    expect(verdict.kind).toBe("fail");
    if (verdict.kind === "fail") {
      expect(verdict.reason).toBe("checks-failed");
      expect(verdict.failed.map((f) => f.name)).toEqual(["check (ubuntu 1/4)"]);
      expect(verdict.waiting.map((w) => w.name)).toEqual(["check (ubuntu 2/4)"]);
      expect(verdict.nextStep).toContain("gh run view");
    }
  });

  it("waits during startup grace when main required checks have not appeared yet, then fails once grace expires", () => {
    const pr = makePr({ statusCheckRollup: [checkRun("review-stamp gate", "COMPLETED", "SUCCESS")] });
    const early = evaluatePullRequest(pr, { ...baseCtx, elapsedMs: 10_000, startupGraceMs: 90_000 });
    expect(early.kind).toBe("wait");
    if (early.kind === "wait") {
      expect(early.reason).toBe("startup-grace");
      expect(early.missingRequired).toHaveLength(6);
    }

    const late = evaluatePullRequest(pr, { ...baseCtx, elapsedMs: 90_000, startupGraceMs: 90_000 });
    expect(late.kind).toBe("fail");
    if (late.kind === "fail") {
      expect(late.reason).toBe("missing-required-checks");
      expect(late.missingRequired).toHaveLength(6);
    }
  });

  it("does not require main checks when targeting a non-main base branch", () => {
    const pr = makePr({ baseRefName: "feature/stack-base", statusCheckRollup: [] });
    expect(evaluatePullRequest(pr, baseCtx).kind).toBe("pass");
  });

  it("detects unpushed local commits when no explicit PR argument was provided", () => {
    const openPr = makePr({ headRefOid: SHA_B });
    const syncing = evaluatePullRequest(openPr, { elapsedMs: 0, startupGraceMs: 90_000, explicitPrArg: false, localHead: SHA_A });
    expect(syncing.kind).toBe("wait");
    const mismatch = evaluatePullRequest(openPr, { elapsedMs: 30_000, startupGraceMs: 90_000, explicitPrArg: false, localHead: SHA_A });
    expect(mismatch.kind).toBe("fail");
    if (mismatch.kind === "fail") expect(mismatch.reason).toBe("head-mismatch");

    const mergedPr = makePr({ state: "MERGED", headRefOid: SHA_B });
    const staleMerged = evaluatePullRequest(mergedPr, { elapsedMs: 0, startupGraceMs: 90_000, explicitPrArg: false, localHead: SHA_A });
    expect(staleMerged.kind).toBe("fail");
    if (staleMerged.kind === "fail") expect(staleMerged.reason).toBe("merged-stale-head");
  });
});

describe("waitForChecks", () => {
  it("reports missing smoke when the global timeout is shorter than startup grace", async () => {
    const h = fakeHarness([{ kind: "ok", pr: makePr({ statusCheckRollup: withoutSmoke() }) }]);
    expect(await waitForChecks(defaultOpts({ timeoutSeconds: 10 }), h.deps)).toBe(1);
    expect(h.errors).toContain(`Missing required checks: ${SMOKE}`);
  });

  it("polls while checks are in progress and exits 0 when only bellwood/review remains pending", async () => {
    const pendingPr = makePr({
      mergeStateStatus: "BLOCKED",
      statusCheckRollup: [
        ...withoutSmoke(),
        checkRun(SMOKE, "IN_PROGRESS", null),
        statusCtx(REVIEW_STATUS_CONTEXT, "PENDING"),
      ],
    });
    const donePr = makePr({
      mergeStateStatus: "BLOCKED",
      statusCheckRollup: [...mainRequiredGreen(), statusCtx(REVIEW_STATUS_CONTEXT, "PENDING")],
    });
    const h = fakeHarness([
      { kind: "ok", pr: pendingPr },
      { kind: "ok", pr: pendingPr },
      { kind: "ok", pr: donePr },
    ]);

    const claimPolls: number[] = [];
    const code = await waitForChecks(defaultOpts({ intervalSeconds: 10 }), {
      ...h.deps,
      checkMigrationClaims: async () => {
        claimPolls.push(h.calls());
        return { kind: "ok", claims: [] };
      },
    });
    expect(code).toBe(0);
    expect(claimPolls).toEqual([3]);
    expect(h.calls()).toBe(3);
    expect(h.sleeps).toEqual([10_000, 10_000]);
    expect(h.logs.filter((l) => l.startsWith("[wait-checks]"))).toHaveLength(1);
    expect(h.logs[0]).toContain(`${SMOKE} (IN_PROGRESS)`);
    expect(h.logs.some((l) => l.startsWith("PASS:"))).toBe(true);
    expect(h.errors).toEqual([]);
  });

  it("exits 1 immediately without sleeping when PR has merge conflicts", async () => {
    const dirtyPr = makePr({
      number: 407,
      mergeable: "CONFLICTING",
      mergeStateStatus: "DIRTY",
      statusCheckRollup: [checkRun("review-stamp gate", "COMPLETED", "SUCCESS"), statusCtx(REVIEW_STATUS_CONTEXT, "PENDING")],
    });
    const h = fakeHarness([{ kind: "ok", pr: dirtyPr }]);

    const code = await waitForChecks(defaultOpts({ prRef: "407" }), h.deps);
    expect(code).toBe(1);
    expect(h.sleeps).toEqual([]);
    expect(h.errors.join("\n")).toContain("merge conflicts");
    expect(h.errors.join("\n")).toContain("Next step:");
  });

  it("exits 2 on --once when checks are still pending", async () => {
    const pendingPr = makePr({
      statusCheckRollup: [
        ...withoutSmoke(),
        checkRun(SMOKE, "IN_PROGRESS", null),
      ],
    });
    const h = fakeHarness([{ kind: "ok", pr: pendingPr }]);
    const code = await waitForChecks(defaultOpts({ once: true }), h.deps);
    expect(code).toBe(2);
    expect(h.sleeps).toEqual([]);
  });

  it("retries transient gh errors up to the limit and fails immediately on permanent errors", async () => {
    const transient = { kind: "failed" as const, code: 1, stderr: "HTTP 502 Bad Gateway", timedOut: false, missing: false };
    const recovering = fakeHarness([transient, transient, { kind: "ok", pr: makePr() }]);
    expect(await waitForChecks(defaultOpts({ intervalSeconds: 5 }), recovering.deps)).toBe(0);
    expect(recovering.sleeps).toEqual([5_000, 5_000]);

    const exhausted = fakeHarness(Array.from({ length: MAX_TRANSIENT_QUERY_ERRORS }, () => transient));
    expect(await waitForChecks(defaultOpts({ intervalSeconds: 5 }), exhausted.deps)).toBe(1);

    const noPr = fakeHarness([{ kind: "failed", code: 1, stderr: "no pull requests found for branch \"foo\"" }]);
    expect(await waitForChecks(defaultOpts(), noPr.deps)).toBe(1);
    expect(noPr.sleeps).toEqual([]);

    expect(classifyGhQueryError({ kind: "failed", code: "ENOENT", stderr: "", timedOut: false, missing: true }).retryable).toBe(false);
  });

  it("exits 1 on timeout when waited checks stay pending", async () => {
    const pendingPr = makePr({
      statusCheckRollup: [
        ...withoutSmoke(),
        checkRun(SMOKE, "IN_PROGRESS", null),
      ],
    });
    const h = fakeHarness([{ kind: "ok", pr: pendingPr }]);
    const code = await waitForChecks(defaultOpts({ intervalSeconds: 10, timeoutSeconds: 20 }), h.deps);
    expect(code).toBe(1);
    expect(h.sleeps).toEqual([10_000, 10_000]);
    expect(h.errors.join("\n")).toContain("FAIL (timeout)");
  });

  it("acceptance S4/S8/S11: retries GitHub GraphQL EOF and HTTP/2 transport drops while failing immediately on permanent errors", async () => {
    const transientStderrs = [
      'Post "https://api.github.com/graphql": EOF',
      'Get "https://api.github.com/repos/a/b": unexpected EOF',
      "http2: client connection lost",
      "write tcp 127.0.0.1: broken pipe",
      "read tcp 10.0.0.1:443: i/o timeout",
    ];
    for (const stderr of transientStderrs) {
      expect(isTransientGhError(stderr), stderr).toBe(true);
      expect(classifyGhQueryError({ kind: "failed", code: 1, stderr, timedOut: false, missing: false }).retryable, stderr).toBe(true);
    }
    for (const permanent of ["HTTP 401 Unauthorized", "HTTP 404 Not Found", "GraphQL: Field 'bogus' doesn't exist"]) {
      expect(isTransientGhError(permanent), permanent).toBe(false);
    }

    const eof = { kind: "failed" as const, code: 1, stderr: 'Post "https://api.github.com/graphql": EOF', timedOut: false, missing: false };
    const h = fakeHarness([eof, eof, { kind: "ok", pr: makePr() }]);
    expect(await waitForChecks(defaultOpts({ intervalSeconds: 5 }), h.deps)).toBe(0);
    expect(h.sleeps).toEqual([5_000, 5_000]);

    // Retries transient GraphQL EOF returned by checkMigrationClaims and caps retries at MAX_TRANSIENT_QUERY_ERRORS.
    let claimCalls = 0;
    const claimRetry = fakeHarness([{ kind: "ok", pr: makePr() }]);
    const claimCode = await waitForChecks(defaultOpts({ intervalSeconds: 5 }), {
      ...claimRetry.deps,
      checkMigrationClaims: async () => {
        claimCalls += 1;
        if (claimCalls <= 2) {
          return { kind: "incomplete", reason: 'gh api failed: Post "https://api.github.com/graphql": EOF' };
        }
        return { kind: "ok", claims: [] };
      },
    });
    expect(claimCode).toBe(0);
    expect(claimCalls).toBe(3);
    expect(claimRetry.sleeps).toEqual([5_000, 5_000]);

    let exhaustedClaimCalls = 0;
    const claimExhausted = fakeHarness([{ kind: "ok", pr: makePr() }]);
    const exhaustedCode = await waitForChecks(defaultOpts({ intervalSeconds: 5 }), {
      ...claimExhausted.deps,
      checkMigrationClaims: async () => {
        exhaustedClaimCalls += 1;
        return { kind: "incomplete", reason: 'gh api failed: Post "https://api.github.com/graphql": EOF' };
      },
    });
    expect(exhaustedCode).toBe(1);
    expect(exhaustedClaimCalls).toBe(MAX_TRANSIENT_QUERY_ERRORS);
  });
});
