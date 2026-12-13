# Testing, review, and merge policy

Verification, CI, review, and merge mechanics for this repository. Every task follows the playbook that `.agents/skills/poteto-mode/SKILL.md` selects; this page holds the repository facts those playbooks need. Start with [`../AGENTS.md`](../AGENTS.md) for everyday engineering rules and [`../REVIEW.md`](../REVIEW.md) for path-triggered review checks.

## Local verification

- **Plan review before implementation.** Non-trivial plans pass a read-only premise review (`plan-review`) before coding starts. Do not write compilable stubs or pre-fix failing acceptance tests during the planning phase.
- **Regression tests for bug fixes.** For every bug fix, write a minimal regression test that reproduces the defect and confirm it fails before changing production code. Keep both the pre-fix failure output and the post-fix passing output for the report. When the test can run only on another platform in cloud CI (such as Linux `bwrap` or Windows native), push a test-only commit first to capture the red CI run, or record the pre-fix failure check as `not verified` with the reason and ask the Project Manager how to proceed.
- **Iterating.** While editing or fixing individual failures, run only the targeted test files or screenshot target affected by the change, such as `pnpm exec vitest run <file>` or `pnpm ui:polish shots --only <target>`. Do not chain `pnpm test:related`, full `pnpm ui:polish` runs, or performance benchmarks into repeated `&&` loops after each small edit.
- **Final local gate.** Run the local gate once after all edits are final and right before the final push: `pnpm lint`, `pnpm typecheck`, and `pnpm test:related`. Do not require `pnpm verify` locally—cloud CI runs `verify-smoke (ubuntu)` on every PR (run `pnpm verify` locally only when debugging UI or smoke behavior). Do not edit files while any gate command is running, and never replace that final `pnpm test:related` pass with hand-picked test files. If you edit any file or merge `main` after the local gate starts, rerun all three commands from scratch rather than running a subset.
- **Local test selection.** `pnpm test:related` selects changed tests and tests next to changed modules whose stems match after lowercasing and removing hyphens and underscores. Modules in subdirectories of `src/web/` also select matching tests in the top-level `src/web/` directory. Scoped guards pair specific message and turn components with the behavioral suites that exercise them. Changes in a vendor directory also select its vendor test. The selector adds matching `SCOPED_SOURCE_GUARDS` and the tree-wide `ALWAYS_RUN_TESTS`, respecting Vitest project exclusions. Cloud CI covers transitive dependencies, configuration and setup changes. Use `--dry-run --explain` to see each selection reason. Local concurrency defaults to half the available CPUs, bounded by four workers and the selected file count. CLI worker flags take precedence over `BELLWOOD_TEST_MAX_WORKERS`.
- **Mandatory extra checks.** Run `src/shared/write-scope.test.ts` whenever sandboxes or write scopes change. For changes touching Feishu, the mesh, the relay, or vendor drivers, also run `pnpm tester` on the resident test bench (`.agents/skills/tester/SKILL.md`).
- **Worker sandbox notes.** Inside a macOS Worker sandbox, tests that need `ps` or a nested `sandbox-exec` skip through `test/sandbox-probes.ts` and still run on CI. `pnpm test:related` ends by listing the test files that skipped this way, and `test/sandbox-probes.test.ts` fails a test that probes the nested sandbox on its own. Workers may disable a vendor CLI's built-in inner sandbox as needed (for example, Claude Code's `dangerouslyDisableSandbox`) when double sandboxing blocks a normal build or test command. Bellwood's outer OS sandbox stays active; never use an inner-sandbox toggle to read Bellwood's data directory (such as `state/`, ledger databases, credentials, or other sessions' files) or to bypass write-scope or permission boundaries. The project setup command installs dependencies outside the sandbox; running `pnpm install` inside the sandbox cannot write the shared pnpm store and builds a separate store of about 1 GB in the ignored `.pnpm-store/` directory, so rerun `pnpm install` only when `package.json` or `pnpm-lock.yaml` changed.
- **Intermittent failures.** Never use `gh run rerun` to hide a flaky test. Record the failing file and error, rerun that file in isolation and record the result. Investigate repeat failures. The four cloud shards provide full-suite verification.

## Cloud checks and handoff

- **Opening PRs.** Open every PR ready for review, never as a draft, after reading the full diff (`.agents/skills/poteto-mode/playbooks/opening-a-pr.md`). When a Worker has GitHub access and the task asks it to open the PR, the Worker opens it; when a Worker lacks GitHub access or the task leaves PR creation to the Project Manager, the Project Manager opens the PR after the Worker pushes. Later fix steps push to the same branch.
- **Required PR checks.** Cloud CI runs `migration-claims` on every PR to `main`, alongside the 4 parallel Ubuntu full-suite shards (`check (ubuntu 1/4)` through `check (ubuntu 4/4)`), `verify-smoke (ubuntu)`, and any path-filtered platform jobs as the hard merge gate.
- **Handoff division.** Implementation Workers push to the branch and hand off right away so verification and cloud CI run together. Exception: when a PR touches platform code that this machine cannot test (Linux `bwrap`, Windows native, or desktop packaging), when the final `pnpm test:related` lists test files that the sandbox made skip, or when the PR has no immediately following review step, wait for the PR's CI checks before reporting done. When that wait exception applies and no PR exists yet because the Worker lacks GitHub access (or the task assigns PR creation to the Project Manager), push the branch and report a problem asking the Project Manager to open the PR. After the Project Manager opens the PR and replies with the PR number, run `node scripts/wait-checks.ts <PR>` in the same session and report done only after all required cloud checks pass.
- **Waiting for CI.** Use `node scripts/wait-checks.ts <PR>` (or `node scripts/wait-checks.ts` on the PR branch; `check` takes about 3 minutes). Do not use `gh pr checks --watch`: it hangs on `bellwood/review` (which stays pending until the independent verdict passes on high-risk paths) and on merge conflicts where `pull_request` workflows never start. `scripts/wait-checks.ts` ignores pending `bellwood/review`, fails immediately on merge conflicts or red checks, and rechecks migration claims against current `main` and open PRs before reporting green. A PR that is only behind `main` still passes, because the merge queue retests it on the latest `main`.
- **Red checks.** A red check is yours to fix, including Linux `bwrap` and Windows jobs this machine cannot run. If the same failure is red on `main` or the test is flaky, report it as a problem instead of reporting done.
- **Layered cloud workflows.** `check` (4 Ubuntu shards) runs on every pull request with no path filter so branch protection can require `check (ubuntu 1/4)` through `check (ubuntu 4/4)`. Touching platform code, drivers, process, pipe, git, or sync layers, `apps/windows/**`, or `test/windows/**` also triggers `.github/workflows/windows.yml`. Touching `apps/**`, packaging scripts, or `pnpm-lock.yaml` triggers the desktop installer workflows. Runs on `main` are never cancelled by a later merge. `.github/workflows/nightly.yml` runs the full suite on Ubuntu, Windows, and macOS against `main` at 14:17 UTC (22:17 Beijing time, off the top of the hour) every night to surface flaky tests. Release candidate tags run the same three suites (`check.yml`, `windows.yml`, `macos.yml`) plus `pnpm verify` on the tagged commit before `.github/workflows/release.yml` publishes anything ([Releasing](releasing.md#releasing)). `scripts/ci-workflows.test.ts` guards these rules and the desktop path filters.

## Small change exception

This repository requires an [independent verdict](#independent-verdict) by default. The Project Manager (PM) may skip dispatching a separate reviewer only after reading the full PR diff and confirming **all** of the following:

- The change stays within one module.
- The root cause is clear.
- The fix involves no design choice.
- No changed path matches [Paths that require a review stamp](../REVIEW.md#paths-that-require-a-review-stamp) on `main`.

If any condition fails or is uncertain, use independent review. File count, a tests-only or docs-only diff, and an automatic review stamp never establish eligibility on their own.

The PM applies the review checklist and matched rules and checks the evidence, including passing guard tests for documentation and rule-only changes. Before queueing, the PM must confirm all CI checks are green for that head and [record the verification](#merging-and-post-merge). Repeat the PM verification on every new head, even for an identical patch. This also applies to PRs already open.

Both routes retain the local and cloud gates, required real-surface checks, prompt-cache requirements, merge queue, and this project's post-merge blind review of each batch.

## Independent verdict

Steps 1 and 3 of `.agents/skills/poteto-mode/playbooks/shipping.md` apply. Bellwood adds:

- **Who.** The Project Manager dispatches a Worker or Task Graph review step that wrote no part of the change. Prefer a different vendor from the implementation when one is available, and never hold a PR for want of one. The verifier does not fix; fixes go to a fresh Worker.
- **What it does.** After "Before you review" in `REVIEW.md` on `main`, run the change on the real surface below, parent against head, and read the diff against `src/shared/review.ts`, the `REVIEW.md` rules matched by `node scripts/match-review-rules.ts --git`, and the written rules in `AGENTS.md` and `docs/` it touches. Run the related test files (and `pnpm verify` only when verifying UI or smoke behavior locally, as cloud CI runs `verify-smoke (ubuntu)`); with a PR, check cloud CI with `node scripts/wait-checks.ts <PR>` instead of the full `pnpm test:related`. Grade findings per "Grade every finding" in `REVIEW.md`: report poteto-mode's `PASS+NOTES` as `PASS` with notes in "问题", and record red CI, merge conflicts, or unavailable-vendor prompt-cache waivers in "问题" for the Project Manager at the merge gate rather than issuing a product `FAIL`.
- **Documentation and rule-only PRs.** Under independent review, the verdict is the guard tests passing (`pnpm test:related` selects them) plus one read of the diff by a Worker that did not write it.
- **A verdict covers a patch.** After `main` moves, compare `git diff $(git merge-base origin/main <sha>) <sha> | git patch-id --stable` at the verdict SHA and the current head. An equal patch id keeps the verdict without a new run; otherwise follow Shipping step 3.
- **After a `FAIL` (2-round cap).** After a first `FAIL`, a fresh Worker fixes it, and a fresh verdict on the new head checks the fix and same-root-cause variants within diff-touched functions and their direct callers (note variants elsewhere as `[Nit]` or follow-up). Review rounds cap at 2: after a second `FAIL`, stop dispatching fixes and have the Project Manager hand the branch to a read-only premise review to challenge the assumptions behind the failed fixes (`principle-attack-the-premise`) before deciding next steps.

### Verify on the real surface

In independent review, the verifier runs these checks for the verdict without duplicating full real-device runs during implementation. Under the small change exception, the PM verifies that the required runs compared parent against head and checks the results. Verification proves the behavior on the real artifact, never a proxy (`principle-prove-it-works`). An inconclusive or wrong-surface run is not a pass: say so in the report.

- **Web changes.** Drive the changed screen in a real browser against an isolated Bellwood instance with a separate temporary data directory. For interface or interaction changes, pursue the user's goal from the rendered screen like a first-time user, and check wide and narrow widths.
- **Native desktop changes.** Changes to the native shell, window sizing, native shortcuts, or OS-level interactions need a Computer Use run on a real machine against a temporary build and an isolated data directory. Use an authorized session and obtain the required human confirmations first, and respect the block on a Worker controlling its own workbench. If no authorized session can run, say which scenario stayed unverified and why.
- **Vendor CLIs.** Prove vendor behavior against the real vendor CLI, locally or on a testbed. Fake events and fake CLIs serve only as automated regression tests. Before running a real CLI locally, verify that the isolated instance cannot alter the user's own vendor config.
- **Feishu, mesh, and relay.** Run these flows on the testbed (`pnpm tester`, `.agents/skills/tester/SKILL.md`) or with Computer Use, or say which flow stayed unverified and why.
- **Local runs.** Run at most one real-environment verification on the local machine at a time.

### Prompt-cache preservation

When a change touches session prompts, vendor launch arguments, or tool and MCP definitions, compare before and after `TokenUsage.cacheRead` from real sessions for every affected vendor under comparable conditions (same vendor, same model, comparable session and warm-up), on the testbed if unavailable locally. Skip this check for other changes. A measured regression of `TokenUsage.cacheRead` fails the verdict and blocks merge. When a change shortens the stable prefix, a regression means a lower `hit(t)` on single-request turns or a higher `uncached(t)`, not a lower absolute `cacheRead`. When an affected vendor cannot run either locally or on the testbed, the verifier records the unverified vendor in "问题" without issuing a product `FAIL`; the Project Manager handles the waiver at the merge gate by asking the user with a decision card for that vendor and recording explicit approval with the decision card ID and the user's exact quote in the PR body.

### Updating tests and `REVIEW.md`

Keep per-PR regression fixes, new guards and rules, and the nightly review pass separate:

- **Every `[Important]` fix (inside a fix PR).** Fix the root cause inside diff-touched functions and their direct callers (note same-root-cause variants elsewhere as `[Nit]` or follow-up) and add only a minimal regression test—do not add a structural guard per fix, and add no rule or repo-wide scan in the fix PR. Newly added superfluous guards, defensive code, or tests beyond what the PR needs are `[Important]` findings.
- **New guards and rules (outside a fix PR).** A standalone guard change may land without waiting for repeats when it is a simple, deterministic mechanical check (targeted test, lint rule, or runtime invariant) with zero false positives on the existing codebase; do not pile up fragile regex source or SQL analysis heuristics (`principle-encode-lessons-in-structure`). Add a `Trigger:`, `Check:`, and `Seen in:` entry in `REVIEW.md`, or a heavy repo-wide structural scan guard, only when the same defect class has recurred across at least 3 distinct PRs and net rule/guard count stays <= 0 (delete or consolidate at least one obsolete or overlapping rule or guard in the same PR).
- **Nightly review pass (00:00).** Classify `[Important]` findings from verdicts since the previous pass. Count different PRs across the ledger and existing `Seen in:` references. Check the scheduled list and open PRs before proposing a third-occurrence guard or diff-only rule under the net-zero cap. On every pass, remove obsolete rules and triggers whose code is gone or whose checks are fully automated, and rewrite overlapping or outdated checks to link to the policy that owns the details.

## Merging and post-merge

- **Branch protection and the merge queue.** `main` is protected and merges only through the merge queue. Wait for all checks to finish green, including path-filtered Windows and desktop jobs that ran. Use `gh pr merge <PR>` only with an independent `PASS` covering the current patch. The queue builds a temporary commit on a `gh-readonly-queue/main/...` branch from the latest `main` and any PRs queued ahead, runs the `check` workflow and the review-stamp gate on it, and squash-merges the PR when they pass; a failure removes the PR from the queue. Do not merge `main` into a PR just because it is behind; update the branch only for conflicts or a failure the queue reported. GitHub deletes the head branch after merge. Never push directly to `main`, and never queue a draft.
- **Queueing a [small change](#small-change-exception).** Pin `PR_ID` and `VERIFIED_SHA` from `gh pr view <PR> --json id,headRefOid` before verification. Confirm the full diff, green CI and published PR evidence for that exact PR and SHA. Never substitute a freshly fetched head. Use only this request for the exception:

  ```sh
  gh api graphql -f id="$PR_ID" -f sha="$VERIFIED_SHA" -f query='mutation($id: ID!, $sha: GitObjectID!) {
    enqueuePullRequest(input: {pullRequestId: $id, expectedHeadOid: $sha}) {
      mergeQueueEntry { id pullRequest { id headRefOid } }
    }}'
  ```

  Report success only if the response has no errors and includes a queue entry ID with the verified PR ID and head SHA. Stop and recheck on a head change, unmet prerequisite, error or ambiguous result. Never fall back to `gh pr merge`, auto-merge or a gate bypass.
- **Hard gates.** A PR whose prompt-cache comparison cannot run for an affected vendor merges only after the Project Manager asks the user with a decision card for that vendor, receives explicit approval, and records the decision card ID and the user's exact quote in the PR body. A measured `TokenUsage.cacheRead` regression always blocks merge regardless of any approval.
- **Review stamp for high-risk paths.** For a PR that changes a path listed under "Paths that require a review stamp" in `REVIEW.md`, once the verdict on its head commit is `PASS` and cloud checks are green, the Project Manager posts the required `bellwood/review` `success` commit status with `node scripts/post-review-stamp.ts <PR> --sha <HEAD_SHA> [--account <login>]` (for example `--account maodesikeng-boop` when `gh`'s active account lacks write access) and then adds the PR to the merge queue without waiting for user approval to merge. On each queued commit the gate posts `bellwood/review` `success` only when every PR the commit contains has a `success` on its head, and `failure` otherwise. If the gate carries a prior stamp under the clean merge rule in `REVIEW.md`, or the patch id still matches the verdict SHA, post the stamp on the new head without a new verdict.
- **Evidence in the PR.** In `## Verification`, record the independent verdict, its SHA, and the Worker who issued it. For the exception, record PM verification instead, explaining how the full diff meets each condition and giving the verified head SHA. For either route, list checks and real runs with their outcomes, attach screenshots or a video when they prove a claim, and name anything unverified with the reason.
- **Task Graph and daemon reload.** A Task Graph line shares one PR, and the Project Manager runs `hub graph finish` only after that PR merges. When a merged PR changes the daemon or the web UI, the Project Manager runs `hub self-reload` (with `--build` when `src/web/` changed) so the running daemon serves the new code.

## Updating a PR description

To update a PR description, write the Markdown body to `<file>` and run:

```sh
git fetch origin main
git tag -f -a --cleanup=verbatim pr-body/<PR> -F <file> origin/main
git push -f origin refs/tags/pr-body/<PR>
```

`.github/workflows/pr-body.yml` applies the description to PR `<PR>` and removes the remote tag.
