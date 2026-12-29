---
name: verify
description: "Run the local end-to-end smoke check for Bellwood: build the web app, start a real daemon in a throwaway data directory, log in, render the workbench in headless Chromium, and shut everything down cleanly. Use when reproducing or verifying UI, startup, or smoke behavior locally (cloud CI runs verify-smoke on every PR)."
---

# Verify

`pnpm verify` proves the app still starts and renders on this machine. The script flags runs over its 20-second target.

## Run it

```sh
pnpm verify              # one run
pnpm verify --runs 3     # three runs, with median and range
pnpm verify --out <dir>  # write the screenshot and timing log somewhere else
pnpm verify --composer-layout # also check composer layout and interactions
```

The command exits 0 only if every run passes. It writes the following files and scale screenshots to `/tmp/bellwood-verify-smoke/` by default:

- `workbench-smoke.png`: the rendered workbench.
- `smoke-runs.txt`: the time of each phase in each run, the median, and the range.

Look at the screenshot. A passing run with a wrong-looking screen is still a failure.

The pull request smoke job installs WebKit and runs the composer check.
For local runs, install the browser with `pnpm exec playwright install webkit`.
The check types into the real composer and uses the WebKit timeline to count layout events.
It covers stable single-line typing and edits in the middle of a multiline draft.
It also checks that single-line edits lay out only the textarea. These checks do not depend on machine speed. jsdom cannot measure browser layout.
Chromium and WebKit record composited frames around a short send and compare the returning placeholder with its original painted width and ink coverage. They check the caret color and verify that typing across the wrap boundary, deleting back to one row, pasting text, and composing text preserve the draft. The composition test uses browser events and does not start an OS input method.
WebKit checks the wrap boundary again with a coarse pointer at the Compact scale, the one scale where the textarea's 16px font floor applies.
The check writes `composer-layout.txt` and interaction screenshots under the same output directory.

## What one run checks

`scripts/verify-smoke.ts` runs these steps in order and stops at the first failure:

1. Build the web app with `vite build`.
2. Start `src/daemon/main.ts` with a temporary `AGENT_HUB_HOME`, a temporary `HOME`, and a random free port. The default vendor is the fake claude from `test/fake-claude/`. Other vendors point at paths that do not exist, so no real CLI starts and your own config stays untouched.
3. Open the passwordless login link and expect a 302 with a session cookie.
4. Call `GET /api/health` and `GET /api/state` with that cookie.
5. Open the ordinary build on a clean Chromium page. Check the Projects navigation and Router composer on first entry, then reload with each obsolete desktop preference. Inject one malformed state response, use Try again, and require the same desktop with no fallback. Console errors and page errors fail the run. Drag the list divider, reset it, and check persistence across reload.
6. Open Settings and press its header. The recorded macOS bridge must receive drag and zoom messages while Settings stays open. Close and the Router composer must accept clicks without triggering the bridge. Check a long computer name and New PM on desktop and touch phone.
7. Resize the desktop shell at all four interface scales. Test the project list and conversation, type a draft at 375px, and check it after widening. Test every conversation header control at 320, 375, 390, 600, and 839px and at the wide baseline. Exercise the project title, profile, native window clearance, Work and Done history, a finished Worker, the Projects popover, saved widths, and Usage meters in both themes. A narrow mouse viewport must stay on desktop. Save 2x screenshots.
8. At Compact and XL, check every Settings category at 1280, 960, and 700px, and visit phone Settings pages in a separate 390px touch context. Verify keyboard focus, order, and containment in General and New PM. Enter a valid name, open Main folder and Model, and require Choose… on devices with a folder picker.
9. Open the first Project Manager, send a message, wait for the fake reply to render and the user message to be stored as `replied`, then capture `workbench-smoke.png`.
10. Type, click Work, then tab away and back. Verify a keyboard outline only for keyboard navigation and check the Copy button inside the reply's code block. In a separate project, send a first turn, wait for its reply, then send `hi` and check the full placeholder and caret in Chromium.
11. Stop the daemon the way the desktop shell does: `SIGTERM` on macOS and Linux, `POST /admin/shutdown` on Windows. The daemon must exit with code 0, and no child process it recorded in `state/child-processes.json` may still be alive.
12. Start a second daemon on the same `AGENT_HUB_HOME`, verify the conversation and both messages survived unchanged, and stop it cleanly.
13. Delete the temporary directory and check that it is gone.

## When to use it

- **Before pushing.** Run the targeted checks for your change, then follow the route that applies ([local verification](../../../docs/review-and-merge.md#local-verification)).
  - With confirmed full CI on a PR to `main`, push after the targeted checks.
  - Without confirmed full CI on a PR to `main`, run `pnpm lint`, `pnpm typecheck` and `pnpm test:related` before pushing or handing off.
- Cloud CI runs `verify-smoke (ubuntu)` on every PR to `main`, so run `pnpm verify` locally only when verifying UI or smoke behavior.
- **Handoff division.** After pushing and opening the PR, Implementation Workers hand off immediately so independent review and cloud CI run in parallel. The reviewer reports the verdict and CI results together. Only when there is no downstream review step should Implementation Workers run `node scripts/wait-checks.ts <PR>` before reporting done.
- Changes to the Linux `bwrap` sandbox, Windows native code, or packaging cannot be tested here. The matching cloud job on the PR is their only test.

If a run fails, read the error line in `smoke-runs.txt` first. It names the step and includes the daemon's stderr when the daemon exits early. Never rerun a failed cloud job with `gh run rerun` to hide a flaky test. Report the flake as a finding.

## Extend it

Add a check to `runOnce` in `scripts/verify-smoke.ts` only if it is fast and catches a failure that unit tests miss. Keep a full run under `VERIFY_SMOKE_BUDGET_MS` in `src/shared/limits.ts`.
