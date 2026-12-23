# Contributing to Bellwood

Thanks for helping. This guide covers how to report a problem, set up a checkout, and get a pull request merged. `AGENTS.md` holds the full engineering rules; this file is the short version for human contributors.

## Report a problem

- **Security issue:** do not open a public issue. Follow [SECURITY.md](SECURITY.md).
- **Bug:** open a bug report. Include the Bellwood version, OS, install method, and the agent CLI involved. Attach the tail of `~/.agent-hub/state/logs/daemon.log` after you remove tokens, keys, and chat content.
- **Feature idea:** open a feature request and describe the problem before the solution.

## Set up

Requires Node.js 24.12 or later, pnpm 10, and git.

```sh
pnpm install --frozen-lockfile
pnpm start    # builds dist/web and starts the daemon on 127.0.0.1:4317
```

## Before you push

Run the targeted checks for your change, such as the tests next to the code you edited. For a bug fix, show the regression test failing before the fix and passing after it.

With confirmed full CI on a PR to `main`, push after the targeted checks. CI runs lint, typecheck and the full suite across four Ubuntu shards.

Without confirmed full CI on a PR to `main`, all three of these commands must also pass:

```sh
pnpm lint
pnpm typecheck
pnpm test:related   # changed tests, co-located tests, vendor tests and lightweight guards
```

Cloud CI runs `verify-smoke (ubuntu)` (`pnpm verify`, real daemon plus headless Chromium smoke check) on every PR to `main`. Run `pnpm verify` locally when debugging UI or startup behavior.

By default, `pnpm test:related` compares your branch with `origin/main`, so run `git fetch origin main` first. See [local verification](docs/review-and-merge.md#local-verification) for what counts as confirmed and for narrower selection. Linux `bwrap` sandbox and Windows tests only run in the cloud, so their PR checks are their tests.

## Pull requests

- Branch from `main` and keep each PR to one change.
- Title the PR in Conventional Commits form, for example `fix(daemon): close the socket on shutdown`.
- Fill in the PR template. Write the description, commit messages, code comments, and docs in English.
- Wait for every CI check on the PR to finish green (`node scripts/wait-checks.ts <PR>`, which skips pending `bellwood/review` on paths awaiting an independent verdict and fails immediately on merge conflicts). A red check blocks the merge, even when it looks unrelated. Never rerun a failed job to hide a flaky test; report the flake instead.
- Before merge, obtain an independent `PASS` unless the Project Manager verifies and documents the [small change exception](docs/review-and-merge.md#small-change-exception) for the current PR head.
- Maintainers merge with squash merge. Direct pushes to `main` are blocked.

## Project layout

See the "Directory layout" section of `AGENTS.md`, the full testing, review, and merge rules in [docs/review-and-merge.md](docs/review-and-merge.md), and the documentation index in [docs/README.md](docs/README.md).
