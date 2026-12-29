## Why

<!-- The user goal and the problem in 1–3 short sentences. -->

## What changed

<!-- 1–3 short bullets. -->

## Scope

<!-- What this covers and what it leaves out. -->

## Blast Radius

<!-- Who or what this touches, and why that is safe or risky. -->

## Verification

<!-- Real commands and their results. Keep only the CI line that applies. -->

- [ ] Targeted checks for this change passed, with before and after results for a bug fix
- [ ] With confirmed full CI on a PR to `main`, pushed after the targeted checks
- [ ] Without confirmed full CI on a PR to `main`, `pnpm lint`, `pnpm typecheck` and `pnpm test:related` passed locally
- [ ] Every PR check finished green
