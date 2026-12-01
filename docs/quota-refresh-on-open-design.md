# Refresh usage when the user opens it

> Snapshot: 2026-12-01 (commit `ae78e119`)

## Plan review and decisions

- **Files to review.**
  - This document: the root cause of Claude usage vanishing after a re-login, the single refresh path that replaces the per-vendor cache rules, and what gets deleted.
  - [`src/daemon/quota/quota-refresh.acceptance.test.ts`](../src/daemon/quota/quota-refresh.acceptance.test.ts): every vendor that declares quota, with a real CLI child process and a login that changes no watched file.
  - [`test/e2e/quota-relogin.test.ts`](../test/e2e/quota-relogin.test.ts): the user's incident on a real daemon with an isolated data directory.
  - [`src/web/quota-refresh.acceptance.test.tsx`](../src/web/quota-refresh.acceptance.test.tsx): the popover's refresh on open and its four states.
  - [`src/daemon/quota/provider-quota.ts`](../src/daemon/quota/provider-quota.ts), [`src/shared/api.ts`](../src/shared/api.ts), [`src/web/quota.ts`](../src/web/quota.ts), [`src/web/components/QuotaPopover.tsx`](../src/web/components/QuotaPopover.tsx): skeleton signatures and contracts.
  - [Prototype screenshots](screenshots/quota-refresh/) of the five popover states at 2x.
- **Project Manager plan review.** Use the checks in [plan-standard.md](plan-standard.md#plan-review-and-decisions).
- **Decisions needed.** The popover gains one short status phrase per vendor (section 1). This changes what the user sees, so the user confirms the four states and their copy before implementation:

  | State | Copy on the vendor heading's right | Bars |
  | --- | --- | --- |
  | Settled reading | none | last reading |
  | Refresh in flight | `Updating…` | last reading |
  | Refresh failed or answered nothing | `Not updated since 11:19` | last reading |
  | No reading yet, probe in flight or due | `Loading…` | none |
  | No reading yet, last probe got nothing | `No usage reported` | none |

  The recommended minimum gap between two probes of one vendor is 15 seconds (section 4).

## 1. User goal

> 为什么左侧的额度又不显示claude的了，我刚刚重新登录的

> 一个额度显示老是问题，是不是我们每次都考虑的过多，没有用一个统一的方法收集，每次打开的时候都刷新一下，只不过先显示之前有的，然后刷新出来的先显示，没有刷出来就加载不就可以吗

After any login change (logout, expired credentials, a re-login to the same or another account, or a login done outside Bellwood), opening Usage shows the current login's real usage within seconds. The daemon does not need a restart and the user does not need to refresh by hand. Every vendor that reports usage goes through one collection path, and every open triggers a real refresh that shows the last reading until the new one lands.

### User stories

1. **Re-login outside Bellwood.** I sign in to Claude Code again in a terminal. I click the hourglass on the left rail. Claude still shows my last reading with `Updating…` on the right of its heading. About two seconds later the bars change to the new reading and `Updating…` goes away.

   ![Refresh in flight](screenshots/quota-refresh/usage-refreshing@2x.png)

2. **Expired login.** My Claude login has expired and I don't know it yet. I open Usage. Claude keeps the bars from 11:19 and says `Not updated since 11:19`, so I know the numbers are old. I sign in again, open Usage again, and see `Updating…` and then the current numbers.

   ![Refresh failed](screenshots/quota-refresh/usage-failed@2x.png)

3. **First reading.** I just started Bellwood. I open Usage while the startup probe is still running. Claude has its heading and `Loading…`, and the bars appear when the reading arrives. If Claude answers that this login has no usage limits (an API key login), the heading stays and says `No usage reported`, so I can see Bellwood asked instead of wondering why Claude is missing.

   ![Loading](screenshots/quota-refresh/usage-never@2x.png) ![No usage reported](screenshots/quota-refresh/usage-none@2x.png)

4. **A quick look.** I open Usage out of curiosity and close it right away. The popover shows the settled bars with no status phrase once the refresh lands. Closing stops all polling. Nothing else on the page changes, and the next open asks again.

   ![Settled](screenshots/quota-refresh/usage-settled@2x.png)

The moments plan-standard asks about:

- **Entry point.** The rail hourglass stays as it is. Its sand level shows the highest current window, so the user sees what it is for before clicking.
- **Leaving without action.** Opening starts at most one probe per vendor (limited by section 4), and the popover keeps no local state after it closes. The conversation behind it stays open.
- **Core task beside ongoing work.** The popover is non-modal. The user reads it and clicks back into the conversation, which closes it.
- **What to close.** Only the popover. `Escape` or a click outside closes it and returns focus to the hourglass.

The original 11:27 popover, for comparison:

![Before: Claude missing after a re-login](screenshots/quota-refresh/before-claude-missing.png)

## 2. Current state and history

### How usage reaches the popover today

1. `createProviderQuota` (`src/daemon/quota/provider-quota.ts:30`) builds one `createFetchedQuota` cache per vendor that declares `quota` in its spec. Each cache keys on a fingerprint of the binary path, the managed secret digest, and the vendor's `quotaScope(home, env)`.
2. `createFetchedQuota.getSnapshot` (`src/daemon/quota/fetched-quota.ts:112`) answers from the cache until `until`, otherwise starts one probe. A successful reading stays for `FETCHED_QUOTA_FRESH_MS` (60 s) or until its earliest window resets. An error or zero recognized groups stays for `FETCHED_QUOTA_RETRY_MS` (30 s). A probe that answers `null` ("this login has no subscription quota") is cached with `until: Infinity` (`fetched-quota.ts:134`).
3. `GET /api/quota` returns `mergeFetchedQuotas(...).get()` (`src/daemon/ui-server/routes-catalog.ts:89`).
4. The web `useFetchedQuota` hook (`src/web/quota.ts:30`) polls that endpoint every 60 s, or every 30 s after an empty answer, while the popover is open, and again on window focus. `RailUsage` (`src/web/components/AppRail.tsx:143`) preloads once for the hourglass.
5. Bellwood's own provider login calls `quota.refresh(vendor)` through `onVendorChanged` (`src/daemon/daemon.ts:409`), and `hub models --refresh` calls `getSnapshot({ refresh: true })`. Both invalidate the cache. Nothing in the popover path does.

### Root cause

- [Measured] A logged-out Claude Code answers `get_usage` with `{"subscription_type":null,"rate_limits_available":false,"rate_limits":null}`. Checked with the installed `claude` 2.1.333 and an empty `CLAUDE_CONFIG_DIR` (planning probe recorded in the Worker report).
- [Measured] `queryClaudeQuota` maps `rate_limits_available === false` to `null` (`src/vendors/claude/quota.ts:47`). Codex maps `authentication required to read rate limits` to `null` (`src/vendors/codex/quota.ts:19`). Antigravity maps empty `/usage` output to `null` (`src/daemon/quota/fetched-quota.ts:48`).
- [Measured] `null` is cached with `until: Infinity` (`fetched-quota.ts:134`). Only a fingerprint change, an explicit invalidate, or a daemon restart starts another probe. Every web poll returns the same empty answer.
- [Measured] Claude's fingerprint (`claudeQuotaScope`, `src/vendors/claude/quota.ts:24`) reads the config directory path, the `accountUuid` and `organizationUuid` from `~/.claude.json`, and the file stamps of `.credentials.json` and `settings.json`. On macOS the credentials live in the keychain item `Claude Code-credentials`, and `~/.claude/.credentials.json` does not exist (context: the user's machine at 11:24). A re-login to the same account rewrites the keychain and `~/.claude.json`, but the account UUIDs are the same, so the fingerprint string does not change.
- [Measured] Reproduced on the unchanged code for all three vendors: after a `null` answer, a login that changes no watched file keeps `get()` empty across five minutes of 60-second steps with exactly one probe. Only `getSnapshot({ refresh: true })` recovers (temporary test run during planning, same fixtures as the acceptance test).
- [Measured] Reproduced on a real daemon with an isolated data directory and fake Claude: the startup probe answers logged out, the fake then answers 2% used, and 45 seconds of `GET /api/quota` show no Claude group and no second `get_usage` (baseline log in section 8).
- [Inferred] At some point before 11:24 the user's Claude login could not read usage (expired or signed out), the startup probe or a poll got `rate_limits_available: false`, and the cache pinned the empty answer. The 11:33 `hub models --vendor claude --refresh` invalidated the cache, so the popover probably recovered then. Nothing in the user's own path would have.

### Why it came back ("又")

The design asks the daemon to know when the login changed, and it can only see files. Each earlier fix added one more signal or one more cache rule:

- `26f7ef1f` (#131): Antigravity usage probed when the popover opens, cached for 5 minutes.
- `43d70fad`: failed lookups cached briefly instead of for the full TTL.
- `48fd8deb` (#435, 2026-11-24): per-vendor `quotaScope` fingerprints, and "this login has no quota" cached forever until the fingerprint changes, so API key users would not spawn a probe every 60 s. This introduced `until: Infinity`.
- `a53e6c10` (#470): keep the last reading visible while the popover refreshes.
- `f03c96f3` (#519): reconcile fetched quota with exhaustion observed from turns, and clear observations on `onScopeChanged`.

Any login change a fingerprint does not cover leaves the popover empty: a keychain login, a token refresh, a server-side revocation, or a CLI that stores its login somewhere new after an update. The structure causes the problem: a forever cache whose correctness depends on the fingerprint being complete. The repository rule (AGENTS.md, "Caches and state bounds" rule 1) already says empty or failed results get only a short retry.

### Core concepts

| State | Writer today | Readers |
| --- | --- | --- |
| Per-vendor cached reading, `until`, `probedAt` | `createFetchedQuota` | `/api/quota`, `hub models` |
| Fingerprint scope | `quotaScope` in each vendor plus secrets digest | `createFetchedQuota` |
| Web query data and freshness timers | `useFetchedQuota` | rail meter, popover, mobile Settings |
| Observed exhaustion from turn errors and `rate_limit` events | `observed-quota.ts` | `hub models` |
| Session `rateLimit` snapshots | ledger | web `quotaUsage(state)` for peers without `currentQuota` |

Two layers decide freshness for the same fact: the daemon's TTL and fingerprint, and the web's own `staleTime` and polling interval. Neither knows whether the user is looking. The missing concept is "the user asked to see usage now".

## 3. Reference designs and approach comparison

- [RFC 5861 `stale-while-revalidate`](https://www.rfc-editor.org/rfc/rfc5861): serve the stored response immediately and revalidate in the background. The cache never decides correctness alone; the next request always triggers revalidation once the response is stale.
- [TanStack Query](https://tanstack.com/query/latest/docs/framework/react/guides/important-defaults) (already a dependency): cached data renders at once, a refetch runs on mount or focus, and `isFetching` is reported separately from `data` so the UI can mark an update in flight.
- [Prometheus scraping](https://prometheus.io/docs/concepts/jobs_instances/): each scrape either records a new sample or sets `up` to 0. The last sample stays queryable, and the failure is a separate, visible fact instead of an empty value.

| | A. Patch the cache | B. Refresh on open, one collector (recommended) | C. Background poller with push |
| --- | --- | --- | --- |
| Change | `until: Infinity` becomes `FETCHED_QUOTA_RETRY_MS`; maybe add the keychain to Claude's fingerprint | Each vendor keeps its last good reading and attempt status; the popover asks for a refresh on every open, limited by a minimum gap | Daemon probes every vendor on a timer and pushes over the WebSocket |
| Fixes this incident | Yes, within 30 s while the popover polls | Yes, on the next open | Yes, within one poll period |
| Login changes not in any file | Recovered by TTL only | Recovered on open | Recovered by timer |
| User sees whether a number is old | No; empty while retrying | Yes, per vendor | Only with extra status |
| CLI processes when nobody looks | Web polling while open only | Startup plus one per open | Constant, all vendors |
| Code | Keeps fingerprints, two TTLs, web freshness polling | Deletes fingerprints, TTLs, web freshness polling | Adds a scheduler and push channel |

Recommendation: **B**. It addresses the root cause (correctness depending on a complete login fingerprint) by removing the fingerprint, not by adding signals. It matches what the user described. C keeps probing CLIs when nobody looks, which #435 deliberately removed.

- **Extend existing concepts.** B extends `ProviderQuota`, the one service every caller already uses, with `snapshot()` and `requestRefresh()`. It does not add a parallel store. `QuotaResponse` gains an optional `vendors` status array instead of a new endpoint, so older and newer daemons and pages keep working with each other through mesh.
- **Model boundaries.** `QuotaRefreshOutcome` is a closed union (`ok`, `unavailable`, `failed`) set only by the collector. The web derives `QuotaVendorPhase` from it in one pure function (`quotaVendorStatuses`) and the popover renders only that phase.
- **Design red flags.** No two ways to read usage: `get()`, `refresh(vendor)`, the TTL cache and the web freshness timers all go. No cache whose correctness depends on knowing an external identity. No silent empty value: a failure keeps the reading and says so.
- **Old answers.** Each vendor has one in-flight probe. `force` aborts it and starts a new one with a new generation, and a settled probe writes only if its generation is current, so a slow answer from the previous login cannot overwrite a newer one.

## 4. Performance and bounds

| Constant | Value | Where | Reasoning |
| --- | --- | --- | --- |
| `QUOTA_REFRESH_MIN_INTERVAL_MS` | 15,000 | `src/shared/limits.ts` | One vendor CLI probe takes about 1 to 3 s. Reopening Usage repeatedly starts at most 4 probes per vendor per minute; a month of heavy use (100 opens a day) is about 9,000 probes for 3 vendors. `force` (Bellwood login, `hub models --refresh`) skips it. |
| `QUOTA_REFRESHING_POLL_MS` | 1,000 | `src/web/limits.ts` | The popover re-reads the daemon snapshot only while a vendor reports `refreshing`, bounded by `FETCHED_QUOTA_TIMEOUT_MS` (20 s): at most 20 cheap reads per open. |

State is one entry per quota-capable vendor (3 today) holding one reading and one attempt record, so it does not grow. `snapshot()` is synchronous and spawns nothing. Deleted: `FETCHED_QUOTA_FRESH_MS`, `FETCHED_QUOTA_RETRY_MS`, `CLAUDE_QUOTA_ACCOUNT_CACHE_MAX_ENTRIES` and the Claude account LRU.

Stable references: `quotaVendorStatuses` caches by response object in a `WeakMap`; `useFetchedQuota` keeps returning memoized rows and statuses so the popover's `memo` holds.

The last reading is kept in daemon memory only. After a daemon restart the startup refresh fills it within seconds, and the open page keeps its React Query copy meanwhile.

## 5. Cross-vendor and cross-platform unification

One rule set covers every vendor with `quota` in `src/shared/vendors.ts` (Claude, Codex, Antigravity today). A future vendor implements one file, `src/vendors/<vendor>/quota.ts`, exporting `queryQuota(options): Promise<QuotaResponse | null>` registered in its `daemon.ts`, or declares `spec.quota.fetched` for a text command. `null` means "this login reports no usage". No vendor writes a scope, fingerprint, or cache rule. The acceptance test iterates `VENDOR_LIST` and fails if a quota vendor has no fixture.

No platform code changes. Removing the file fingerprint is what makes macOS keychain logins work; Windows Credential Manager and Linux secret stores behave the same way.

## 6. Deletions

- `src/daemon/quota/fetched-quota.ts`: `createFetchedQuota`, `CachedQuota`, `FetchedQuota`, `FetchedQuotaSnapshot`, `currentWindows`, `mergeFetchedQuotas`. `parseFetchedQuota` and `queryFetchedQuota` stay.
- `src/daemon/quota/provider-quota.ts`: the fingerprint, `get()`, `refresh(vendor)`, `onScopeChanged`, and the `isCurrent` filter. `getSnapshot` stays for `hub models`, rebuilt on `requestRefresh` plus `snapshot`.
- `src/vendors/{claude,codex}/quota.ts`: `claudeQuotaScope`, the account LRU, and `codexQuotaScope`. `src/vendors/agy/quota.ts` (only `agyQuotaScope`). `quotaScope` in `src/vendors/daemon-types.ts` and the three `daemon.ts` files. `src/vendors/_common/setup/file-stamp.ts`, whose only callers are these scopes.
- `src/shared/limits.ts`: `FETCHED_QUOTA_FRESH_MS`, `FETCHED_QUOTA_RETRY_MS`, `CLAUDE_QUOTA_ACCOUNT_CACHE_MAX_ENTRIES`.
- `src/daemon/daemon.ts`: the `onScopeChanged` wiring. Startup calls `requestRefresh()`; `onVendorChanged` calls `requestRefresh({ vendor, force: true })`.
- `src/daemon/ui-server`: `quota.get` in `types.ts` and the route; the route returns `snapshot()` and starts `requestRefresh()` when `?refresh=1`.
- `src/web/quota.ts`: `refreshAfter`, freshness `staleTime`, the freshness `refetchInterval`, focus and reconnect polling, and the `loading` guess. `QuotaPopover`'s `loading` prop gives way to `statuses`.
- Tests that encode the removed rules: in `fetched-quota.test.ts`, the cache tests including "does not probe again after a provider confirms it has no quota until the login changes" (it asserts the bug); in `provider-quota.test.ts`, the account switch through `auth.json`; in `m3.test.tsx`, the freshness polling and retry cases of "最左栏的额度"; in older plans' acceptance files, `quota-reconciliation.acceptance.test.ts` cases built on `createFetchedQuota`, `onScopeChanged`, and `FETCHED_QUOTA_FRESH_MS` (lines 88, 148, 559), `codex-catalog-quota.acceptance.test.tsx` S9 and S14 popover cases (lines 161, 198), and `probe-teardown-cleanup.acceptance.test.ts` S3a and S4 (lines 436, 506). Each is rewritten against `requestRefresh`, `snapshot`, and `close` with the same guarantee (probe start time recorded for reconciliation, close aborts and awaits every probe, no empty flicker on reopen). The implementation report lists each one.
- Docs: the freshness and fingerprint descriptions in `docs/codex-catalog-and-quota-refresh-design.md` and `docs/probe-teardown-cleanup-design.md` get a pointer to this document.

Kept, with reasons:

- `src/daemon/quota/observed-quota.ts`: it learns exhaustion from turn errors and `rate_limit` events for every vendor, including the five without a usage endpoint, and feeds `hub models` scheduling. A refresh cannot see those vendors. Its `reconcileFetched` already clears an observation when a newer probe shows the window allowed, which covers the account switch that `onScopeChanged` handled.
- Web `quotaUsage(state)` from session snapshots: it serves only peers whose daemon predates `currentQuota` (#435). Removing it is a mesh compatibility decision and does not touch this root cause.

## 7. Skeleton files

- `src/shared/api.ts`: `QuotaRefreshOutcome`, `VendorQuotaStatus`, optional `QuotaResponse.vendors`, `QUOTA_REFRESH_PARAM`.
- `src/shared/limits.ts`: `QUOTA_REFRESH_MIN_INTERVAL_MS`.
- `src/web/limits.ts`: `QUOTA_REFRESHING_POLL_MS`.
- `src/daemon/quota/provider-quota.ts`: module invariants, `snapshot()` and `requestRefresh()` contracts (bodies throw).
- `src/web/quota.ts`: `QuotaVendorPhase` and `QuotaVendorStatusView`. Implementation adds the pure `quotaVendorStatuses(response)` that derives them.
- `src/web/components/QuotaPopover.tsx`: `statuses` prop.
- `src/daemon/quota/quota-refresh.acceptance.test.ts`: the daemon collector for every quota vendor.
- `test/e2e/quota-relogin.test.ts`: the incident on a real daemon.
- `src/web/quota-refresh.acceptance.test.tsx`: refresh on open and the popover states.

Implementation also changes `src/daemon/daemon.ts`, `src/daemon/ui-server/{routes-catalog,types}.ts`, `src/daemon/agent-api/model-quotas.ts` (drop the `get()` fallback), `src/web/client.ts` (`fetchQuota` accepts `{ refresh }`), `src/web/components/AppRail.tsx` and `src/web/WorkbenchSettings.tsx` (pass `refresh` on open and `statuses` to the popover), and `docs/ui-standard.md` (`QuotaPopover` status phrase).

## 8. Verification plan

### User story coverage

| Story | Acceptance test | Real-environment walkthrough |
| --- | --- | --- |
| 1 Re-login | `quota-refresh.acceptance` "shows the new login's usage on the next refresh after a logged-out answer" (each vendor); `quota-relogin` e2e; web "shows the last reading marked Updating at once…" | Isolated daemon with fake Claude logged out, then logged in; reviewer opens Usage from the rail and records the sequence |
| 2 Expired login | daemon "keeps the last reading, marked by its probe time…"; web "keeps the last reading and shows when it was last updated…" | Same daemon, fake switched back to logged out after a reading |
| 3 First reading | daemon "answers a snapshot without starting a probe"; web "shows the vendor as Loading…" and "names a vendor that answered without usage…" | Fresh isolated daemon, popover opened during the startup probe |
| 4 Quick look | web "asks for a fresh refresh on every open and none while Usage stays closed" and the polling stop in the first web test | Reviewer opens and closes Usage repeatedly, checks probe count in the fake log |

### Acceptance scenarios

1. **Re-login without restart.** First the vendor answers logged out. Next the user signs in outside Bellwood and opens Usage after the minimum gap. User sees the new reading.
2. **Logout or expiry.** First a reading arrives. Next the vendor answers logged out. User sees the old reading with `Not updated since <time>`.
3. **Account switch.** First account A's reading. Next account B. User sees B's reading on the next refresh.
4. **Probe budget.** Repeated opens within 15 s start one probe per vendor; `force` starts another.
5. **Old answer.** A slow probe for the old login is superseded by a forced probe for the new login. User sees only the new login's reading.
6. **Never fetched.** `Loading…` while the first probe runs, `No usage reported` if it answers nothing.
7. **Older daemon.** A response without `vendors` renders as today with no status phrase.

Categories from plan-standard:

1. Two consecutive turns: not applicable; usage has no conversation turns. Scenario 4 covers two consecutive opens.
2. Daemon restart: the e2e test starts a fresh daemon whose startup probe is the first reading; memory-only state is stated in section 4.
3. State change while work is queued: scenario 5 (login changes while a probe is in flight).
4. REVIEW.md rules matching changed paths: "Caches key on identity, have a limit, and retry failures soon" (no identity key remains; the minimum gap is the only retry rule and applies to every outcome); "Restart recovery finishes what the last run left" (no persisted state; startup refresh); "Async work stops touching the ledger after shutdown starts" (no ledger access; `close()` still aborts and awaits probes, kept from S3a); "Growing data has a cap" (section 4); "Front-end selectors return stable references" (`WeakMap` in `quotaVendorStatuses`); "Stale in-flight queries never overwrite fresh mutations" (generation check in the collector; the web only reads daemon state); "A result is matched to its request by an id both carry" (the popover does not decide when its own refresh finished; it renders the daemon's per-vendor `refreshing` flag); "Interface changes come with a real-browser render" (walkthrough below); "A rewrite keeps what the old code guaranteed" (section 6 list); "Tests wait for events, not for time" (fake timers in web tests; the e2e test polls an observable answer with a timeout above twice the 15 s gap).
5. Reopen with stale data: web tests 1 and 2.
6. One month of data: not applicable to growth; state is fixed per vendor. Probe volume is in section 4.
7. Abnormal vendor output: `failed` outcome for thrown errors and timeouts; zero recognized groups counts as `unavailable`.
8. Every vendor and prompt cache: the daemon test iterates `VENDOR_LIST`. Session prompts, tools, and messages do not change, so there is no prompt-cache impact.
9. macOS, Windows, Linux: no platform code; the daemon tests run on all three CI platforms with the shared fake CLI shim.
10. Layouts: the desktop rail popover and mobile Settings share `useFetchedQuota`; the walkthrough covers wide and narrow. Feishu, `hub` CLI, and mesh: `hub models --refresh` keeps its forced refresh; mesh peers read the same endpoint and older peers are scenario 7.

### Real-environment acceptance plan

- Isolated daemon with a temporary data directory and fake Claude (`test/e2e/harness.ts`), driven by the timeline script below, before and after the fix. After the fix the log must show a second `get_usage` and the Claude group within the 15 s gap plus one probe.
- The same isolated daemon in Chromium through Playwright: open Usage from the rail at wide and narrow widths, capture `Loading…`, `Updating…`, settled, and `Not updated since …` screenshots in sequence.
- Real Claude CLI: the logged-out answer was checked during planning with an empty `CLAUDE_CONFIG_DIR`. The reviewer repeats a logged-in probe read-only against the user's real login. The reviewer does not log the real account out.
- A first-time reviewer starts on the workbench with the goal "check how much Claude usage is left" and chooses actions from each screenshot.
- Not verified: Windows Credential Manager and Linux secret-store logins with a real CLI (no such login on this machine); CI covers the code path with fakes.

### Commands and baseline

```
pnpm typecheck
pnpm exec vitest run src/daemon/quota/quota-refresh.acceptance.test.ts
pnpm exec vitest run src/web/quota-refresh.acceptance.test.tsx
pnpm exec vitest run test/e2e/quota-relogin.test.ts
node <timeline script> <worktree> <log>
pnpm verify
```

Pre-implementation baseline on `ae78e119` plus this skeleton:

- `pnpm typecheck`: exit 0.
- `quota-refresh.acceptance.test.ts`: 19 failed, 1 passed. Every quota vendor fails with `Not implemented` from `snapshot` or `requestRefresh`; "has a login fixture for every vendor that declares quota" passes.
- `quota-refresh.acceptance.test.tsx`: 5 failed, 1 passed. Opening Usage sends no `refresh=1` request, and no status phrase or empty vendor section renders. "renders a daemon without vendor status the same as before" passes.
- `quota-relogin.test.ts`: 1 failed. Claude's usage never appears within 30 s after the re-login, and the response carries no `vendors`.
- Timeline on the unchanged daemon: one `get_usage` at startup and no Claude group across nine opens over 45 s.
