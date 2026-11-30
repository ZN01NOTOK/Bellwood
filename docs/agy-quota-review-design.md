# Antigravity quota replies during Worker review

> Snapshot: 2026-11-30 (commit `f63ad5ad`)

## Plan review and decisions

Review the incident evidence in section 2 and the runnable cases in section 8 before filling in the classifier. Section 7 links the files. The proposed change uses the existing turn failure and explicit Worker retry. No product decision is needed for that recovery path.

## 1. User goal

> 系统通知原文「等你处理，汇报没按格式」。2026-11-30 22:07:18 的 Worker #2122 原始回复为 Individual quota reached，含重置倒计时；当轮被记录为成功。确认产生错误状态的边界，保留可恢复的审查步骤，避免将限额当作审查结论。

A PM following an independent review needs to see why it stopped and when the provider says it can resume. Opening the Worker from the PM conversation to inspect its reply, then closing the panel, leaves the review waiting. After quota returns, the PM can send a follow-up to the same reviewer. Only a real verdict for the target commit can advance the review.

This text prototype uses the existing RPC quota failure and a successful retry in the ledger fixture. The compact agenda truncates the reason. The delivered notice includes the full countdown. The last agenda line shows that work advanced to the next step.

![PM agenda, delivered quota notice and agenda after the same reviewer finishes](screenshots/agy-quota/review-notice.png)

## 2. Current state and history

The PM verified this complete reply in the ledger for Worker #2122 on November 30, 2026.

> ⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 64h54m38s.

| Evidence | Finding |
| --- | --- |
| Incident ledger, #2122 at 22:07:18 Asia/Shanghai (PM-verified) | Bellwood stored the reply above, marked the turn successful and showed “等你处理，汇报没按格式”. |
| Vendor log for the matching session ID (PM-verified) | `acp-server-20261130_220705-24369.log` records `RESOURCE_EXHAUSTED` at 22:07:18.128797 and 22:07:18.130403. This confirms a provider quota failure. The available log does not establish the terminal ACP `stopReason`. |
| [Measured] `src/vendors/_common/acp/turn.ts:27`, `src/vendors/agy/acp-config.ts:358` | On the snapshot, a thrown quota RPC error goes through Antigravity's error classifier. A resolved prompt with `end_turn` reaches the shared success branch unless the vendor's outcome hook reports a failure. Antigravity did not register that hook. Sending the same notice both ways isolates this difference. |
| [Measured] `src/daemon/ledger/turns.ts:359`, `src/daemon/ledger/workers/text.ts:46` | The receipt's request IDs identify the turn. A successful receipt settles the turn as `ok` and takes the report path. A failed receipt settles it as `failed` and carries the provider reason. |
| [Measured] `src/daemon/ledger/pm-agenda.ts:73`, `src/shared/pm-agenda.ts:132` | The agenda formats the latest unformatted report as “等你处理，汇报没按格式”. A `turn_failed` line supplies its own summary. Both cases can leave the graph waiting for the PM, so checking just the step state misses the defect. |
| [Measured] `src/daemon/ledger/workers/reports.ts:42`, `src/daemon/ledger/task-graphs/worker-hooks.ts:185` | The RPC failure leaves the Worker open, its review target intact and its dependent step pending. Sending a new PM message to that Worker and verifying the supplied commit advances the graph. |
| Fixture transport | S1 sends the verbatim ledger reply in two text chunks and resolves the request with `end_turn`. These controlled inputs reproduce the successful ledger outcome. The incident’s original chunk boundaries and completion frame remain unknown. |

Commit `4a3fdac6` moved Antigravity from stream-json results to ACP. The shared ACP driver's optional outcome check already accommodates Kimi, which reads the result for the current prompt from its wire log. Later Antigravity changes in `88e5bf7e` and `ff0e50f3` addressed model selection and session continuation. They concern setup, before the result studied here. The earlier verify-only review design (in `3437df1f^:docs/review-verify-only-design.md`) gave the graph ownership of the review target and commit verification. Both rules still apply. [Antigravity ACP migration](agy-cwd-design.md) and [Task Graph design](task-graph-design.md)

## 3. Reference designs and approach comparison

ACP sends assistant text as updates and finishes the request with a stop reason. Claude Code's SDK also delivers partial stream events and a separate result message. A client can assemble text during the turn and decide completion once. [ACP prompt turns](https://agentclientprotocol.com/protocol/v1/prompt-turn) and [Claude Code streaming output](https://code.claude.com/docs/en/agent-sdk/streaming-output)

A published Antigravity CLI run includes the subscription message and a compact hours/minutes/seconds countdown. Another report documents an old quota error surfacing after a successful resumed turn. These observations motivate using current-turn evidence. They do not establish the packet shape from #2122. [CLI quota result](https://github.com/google-antigravity/antigravity-cli/issues/1018) and [Stale error after resume](https://github.com/google-antigravity/antigravity-cli/issues/1048)

| Candidate | Result for the incident | Cost or failure mode |
| --- | --- | --- |
| Classify the standalone assistant reply in the vendor adapter (selected) | Antigravity recognizes a complete provider quota/reset notice. The ACP driver returns the existing `quota_exceeded` error with the original text at prompt completion. | Depends on the provider's wording. An assistant repeating only the identical notice is indistinguishable on this channel. A quote inside prose, a separate explanatory message, or a review report remains ordinary output. |
| Read structured provider trajectory errors for each prompt | A turn-scoped machine error would distinguish even a verbatim quote. This would be the preferred input if the provider exposed a stable error tied to the current ACP request. | The two log entries identify the session. A per-request ACP identifier would be needed to select a single turn within it. Reading an older error can corrupt a later turn. Correlation, a supported store format and access within the Worker boundary would all need evidence. |
| Recognize quota while parsing Worker reports or formatting the agenda | Could replace the warning in a single view. | Leaves the driver receipt and durable turn successful. Other readers still disagree and the parser must learn a vendor-specific message. |

The adapter owns the provider phrase. The shared ACP driver collects the text of a single assistant message. Chunks with the same ACP message ID belong to that message even when a tool update flushes text to the UI. Without an ID, only chunks within one uninterrupted text segment can be joined. At `end_turn` or `max_tokens`, the driver classifies the complete reply for its completion receipt. Cancellation takes precedence. Kimi checks its wire log with the existing `watchPromptOutcome` hook at `end_turn`. [Dependencies](dependencies.md)

## 4. Performance and bounds

During an Antigravity prompt the driver retains at most one message ID and `MAX_MESSAGE_BYTES` of reply text for classification. A different message, non-text assistant content or an oversized reply disqualifies the candidate for the rest of the turn. Settlement releases the buffer. ACP vendors without a standalone reply classifier do not collect this text.

## 5. Cross-vendor and cross-platform unification

The same receipt reaches the ledger on macOS, Windows and Linux. Antigravity owns its opt-in in `src/vendors/agy/acp-config.ts`. Kimi continues to use its wire outcome. DeepSeek, Cursor and OpenCode continue to use their ACP configuration. Claude Code, Codex and Pi produce receipts through their respective protocols. A future ACP vendor with a similar result shape implements its own existing driver configuration file. None of the classifiers needs platform-specific branches, new launch permissions or prompt changes. [Registered vendors](../src/vendors/registry.ts) and [Platform boundary](../src/daemon/platform/index.ts)

## 6. Deletions

None. The Antigravity adapter already uses the shared turn lifecycle. Do not add an agenda exception, a retry timer, a report parser rule or a migration that rewrites past reviews.

## 7. Skeleton files

- The [ACP error configuration](../src/vendors/_common/acp/types.ts) accepts an optional standalone reply classifier.
- The [ACP stream](../src/vendors/_common/acp/turn-stream.ts) tracks the sole assistant message across tool updates. The [turn driver](../src/vendors/_common/acp/turn.ts) applies it at completion.
- The [Antigravity configuration](../src/vendors/agy/acp-config.ts) recognizes the complete notice and preserves its countdown.
- The [review integration tests](../src/daemon/ledger/task-graph-review.test.ts) drive the real adapter, database, task graph and git verifier with a scripted ACP process.
- The [ACP regression test](../src/vendors/_common/acp/driver.test.ts) sends the same phrase to a DeepSeek-configured driver.
- The [documentation index](README.md) links this plan. The [notice prototype](screenshots/agy-quota/review-notice.png) renders actual fixture output from the working RPC path.

## 8. Verification plan

| Scenario | First | Next | User sees | Runnable test |
| --- | --- | --- | --- | --- |
| S1. Incident and recovery | Start a review pinned to a real commit in a detached worktree. | Have the fixture return the ledger reply in split ACP chunks with `end_turn`. Inspect the agenda without sending a command, then explicitly resume the same Worker and return a valid PASS for that SHA. | A failed turn, a failure notice with countdown, an open reviewer, no verdict, no verification action and no downstream dispatch until the actual review passes verification. | `records a quota-only reply as failed and lets the same reviewer retry` |
| S2. Existing provider error | Start the same review. | Throw a quota RPC error, then take the same retry path. | The same recoverable failure, followed by the next step running. | `records a quota RPC error as failed and lets the same reviewer retry` |
| S3. Quotation or malformed report | Start an Antigravity review. | Quote the notice after a separate explanation, or begin with the notice and append ordinary prose. | The actual unformatted-report reason remains available for a successful unformatted turn. | `handles a quota notice quoted in a separate message`, `preserves prose that starts with a quota notice` |
| S4. Valid citation | Start an independent review. | Submit a valid report quoting the notice in its summary. | PASS proceeds through verification. | `verifies a genuine review that quotes the provider notice` |
| S5. Stop | Start a review, stream a notice. | End the prompt with `cancelled`. | The driver's existing interrupted result takes precedence. | `keeps cancellation authoritative` |
| S6. Other provider | Start a DeepSeek-configured ACP turn. | Ask it to quote the complete Antigravity notice. | Ordinary successful reply. | `keeps an Antigravity quota notice as text for other ACP agents` |

**Baseline.** With production files from `f63ad5ad`, the command below selected seven cases. All seven used the exact incident text, including the warning symbol and reset duration. S1 failed on the database assertion with expected `failed`, received `ok`. All six controls passed. The full review file with the skeleton had one failure and 23 passes.

```sh
pnpm exec vitest run src/daemon/ledger/task-graph-review.test.ts src/vendors/_common/acp/driver.test.ts -t 'quota|quota notice|genuine review'
pnpm exec vitest run src/daemon/ledger/task-graph-review.test.ts
```

**Review regressions.** Two further replays against `f25ee4b9` recorded `ok`. In the first, a tool starts, the notice arrives in two chunks, the same tool completes, and the prompt ends with `end_turn`. In the second, the entire notice arrives in one chunk before `max_tokens`. Both cases now exercise the S1 ledger, countdown, retry and commit-verification assertions. A separate ordinary `max_tokens` reply succeeds. The incident's original completion frame and live account recovery remain unverified.

**Interleaved tool replay.** At `e93f21c4`, the same incident text was split after the first sentence or inside the countdown, using `messageId=reply-1`. At each split, both completion reasons produced a failed ledger turn when the tool completed after both chunks, and an incorrect successful turn when it completed between them. All eight permutations now use the S1 assertions, including the full countdown in the PM notice and Git verification on retry. Separate-message halves, anonymous halves separated by a tool, and a quote followed by an explanation remain ordinary replies.

**Coverage boundaries.** S1–S2 cover two consecutive turns on one session and a fresh explicit retry. For restart before or after a terminal receipt use the existing recovery cases in `src/daemon/ledger/turn-completions.test.ts`. The plan adds no on-disk fields, so older records use the existing reader and require no repair. S5 covers a stop during the turn. Already-queued work uses the existing receipt and deduplicated notification paths covered by `src/daemon/ledger/workers/stale-notices.test.ts`. S3–S5 cover abnormal output. S6 guards the shared vendor boundary, and `src/vendors/kimi/kimi.test.ts` exercises the other installed outcome hook. Reopening a view and large histories have no additional reader, query, cached state or response to stress here. All three OSes run the same parser and use the existing cross-platform fake CLI shim. There is no layout, Feishu, CLI formatting, mesh, window or native shortcut change. All clients consume the same settled state.

**Review rules.** On the snapshot, `git show origin/main:REVIEW.md` matches the following checks.

| Check | Verification |
| --- | --- |
| Read-only Workers never reach a write-capable MCP tool | The adapter reads in-memory reply text. Existing ACP permission gates and their tests still run. |
| Async work stops touching the ledger after shutdown starts | Existing process identity/stream guards run after the vendor check. The integration harness awaits settlement and shuts down the driver before closing its test ledger. |
| Database transactions stay synchronous | The driver decides the outcome before ledger settlement. All git and ACP work in the test happens outside transactions. |
| Growing data has a cap in limits.ts | Reuse the bounded turn buffer described in section 4. |
| Tests wait for events, not for time | Await the matching `turn.ended` and ledger settlement. |
| Persisted fields have a reader and dual retention bounds | No new persisted fields. The test reads the existing failure line and graph state the PM sees. |
| Text shipped to agents holds in any project | The PM receives the existing failure notice and provider text. |
| Planned scenarios cover requirements and pass real tests | The red baseline and the paired controls above exercise the reported notification and eventual commit verification. |
| A result is matched to its request by an id both carry | Match the session and the input message ID in the receipt, including on retry. |
| Ledger state invariants hold across every transition and reader path | S1–S4 check failure versus malformed/valid report, agenda reason, active reviewer, target and downstream admission. |
| A guard detects changes to the behavior it protects | S1 fails against the base. A structured error passes the same assertions. A real review quoting the notice passes verification. |

**Real-environment review.** Start from the PM conversation in an isolated Bellwood instance. A first-time reviewer should determine why work paused, inspect the raw Worker reply, return to the PM conversation, and resume the original review when quota permits. Use Playwright to capture the initial state, opened Worker, return without action, explicit retry and resulting graph/verified commit on desktop and narrow web. Record the full sequence. For S2–S6 capture the terminal request and result alongside the Worker or graph state. Exercise the real Antigravity CLI in a verified isolated home or on the resident bench. Check the complete reply and completion frame against S1. If the bench has no exhausted account, identify the unavailable case and retain the original incident evidence separately. Do not consume an account's allowance to manufacture a reset. Run executable web portions independently of vendor availability.

The outgoing prompt, previous messages, MCP/tool definitions and system prompt stay byte-for-byte on the same code path. This result-only change adds no cache-prefix input. If implementation changes any such input, compare real warmed, same-model `TokenUsage.cacheRead` before and after for every affected vendor under the review policy.

After implementation, rerun the two baseline commands, `pnpm lint`, `pnpm typecheck`, `pnpm test:related` and `pnpm verify`. Include the resident bench vendor checks from the host and the platform CI results in the PR evidence. [Review and merge policy](review-and-merge.md)
