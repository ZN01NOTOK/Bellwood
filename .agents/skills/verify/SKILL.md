---
name: verify
description: "Run the local end-to-end smoke check for Bellwood: build the web app, start a real daemon in a throwaway data directory, log in, render the workbench in headless Chromium, and shut everything down cleanly. Use when reproducing or verifying UI, startup, or smoke behavior locally (cloud CI runs verify-smoke on every PR)."
---

# Verify

`pnpm verify` proves the app still starts and renders on this machine. Three local runs on macOS arm64 took 10 to 12 seconds each. The script flags runs over its 20-second target.

## Run it

```sh
pnpm verify              # one run
pnpm verify --runs 3     # three runs, with median and range
pnpm verify --out <dir>  # write the screenshot and timing log somewhere else
pnpm verify --composer-layout # also check composer layout and interactions
```

The command exits 0 only if every run passes. It writes two files to `/tmp/bellwood-verify-smoke/` by default:

- `workbench-smoke.png`: the rendered workbench.
- `smoke-runs.txt`: the time of each phase in each run, the median, and the range.

Look at the screenshot. A passing run with a wrong-looking screen is still a failure.

The pull request smoke job installs WebKit and runs the composer check.
For local runs, install the browser with `pnpm exec playwright install webkit`.
The check types into the real composer and uses the WebKit timeline to count layout events.
It covers stable single-line typing and edits in the middle of a multiline draft.
It also checks that single-line edits lay out only the textarea. These checks do not depend on machine speed. jsdom cannot measure browser layout.
Chromium and WebKit also check that clearing a one-row draft restyles the textarea, because WebKit otherwise repaints only the cleared text's old area and cuts off the returning placeholder, and that typing across the wrap boundary, deleting back to one row, pasting text, and composing text preserve the draft. The composition test uses browser events and does not start an OS input method.
WebKit checks the wrap boundary again with a coarse pointer at the Compact scale, the one scale where the textarea's 16px font floor applies.
The check writes `composer-layout.txt` and interaction screenshots under the same output directory.

## What one run checks

`scripts/verify-smoke.ts` runs these steps in order and stops at the first failure:

1. Build the web app with `vite build`.
2. Start `src/daemon/main.ts` with a temporary `AGENT_HUB_HOME`, a temporary `HOME`, and a random free port. The default vendor is the fake claude from `test/fake-claude/`. Other vendors point at paths that do not exist, so no real CLI starts and your own config stays untouched.
3. Open the passwordless login link and expect a 302 with a session cookie.
4. Call `GET /api/health` and `GET /api/state` with that cookie.
5. Open the workbench in headless Chromium and wait for the composer. Any `console.error` or `pageerror` fails the run.
6. Open Settings and press the wood beside the top-bar Router input (`scripts/verify-window-drag.ts`). The point must hit a `data-window-drag` region outside `data-no-drag`, a click and a double-click must reach a recorded `windowDrag` bridge as a drag and a zoom with Settings still open, and a click on the rail must then close Settings. With Settings open again, a click on the Router input must close Settings, leave the focus in the input, and never reach the bridge.
7. Resize the desktop shell at every interface scale (`scripts/verify-shell-widths.ts`). At each native minimum, all four columns must fit. Opening the work panel at narrower widths folds the project list, then switches to a full-width work panel below the chat-plus-panel minimum. A fixture page of one finished Worker gives the panel a Recent entry. At every width, the Work header (title and Close), the View all history entry, and the History header (Back to work, title, and Close) must sit inside the panel unclipped and respond to hit testing, and when the panel sits beside the chat, the profile and Browse project files buttons must stay usable in the conversation header. At every scale and at 320, 375, 390, 600, and 839px with the panel closed, every conversation header button must sit inside the header without overlapping another, and the center of each button, plus the profile avatar, name, and chevron, must hit its own button. Real clicks on the profile avatar and chevron must open the selected PM's profile at 320, 375, and 390px at XL and 320px at the other scales. The check also covers draft retention, pane-width restoration, the project list drawer and the usage popover. It saves 2x desktop screenshots in the output directory.
8. Check Settings and New PM by keyboard, scale, and width (`scripts/verify-settings-keyboard.ts`). At the Compact and XL scales, at `1280px` and `390px`, Settings must not scroll sideways. At `860px` and `700px` in both scales, Settings must take the layout its width calls for (categories beside the sheet at `860px`, on top at `700px` Compact, the phone page at `700px` XL), and no category or phone page may scroll sideways. At the default scale, Tab from the General category through Settings, and through the New PM dialog with a valid name and More settings expanded, until focus cycles back to the first stop: focus must stay in the dialog, New PM must reach every control in order, and every stop must show a visible mark (a `2px` opaque outline, or on text fields an opaque field-focus ring with a `1px` spread).
9. Open the first Project Manager in the sidebar, send one message in the composer, wait for the fake Claude reply to render and the message to be stored as `replied`, then capture `workbench-smoke.png`.
10. Type in the composer, then click the work panel toggle (`scripts/verify-tab-focus.ts`). The pressed toggle must not match `:focus-visible`, while `Shift+Tab` back to it must draw the `2px` keyboard outline.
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
