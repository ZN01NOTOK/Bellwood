# Plan and code-skeleton standard

On one branch, commit `docs/<topic>-design.md`, a compiling TypeScript skeleton in the target files, and runnable acceptance tests. Record the baseline showing that every test for new or changed behavior fails and every regression test for an unchanged rule passes. Implementation fills in the skeleton until every acceptance test passes.

## Design document

Write in plain English following `.agents/skills/technical-writing/SKILL.md` and `.agents/skills/unslop/SKILL.md`. Place ``> Snapshot: YYYY-MM-DD (commit `<sha>`)`` directly under `# <Title>` and index the document in `docs/README.md`. `src/docs-guard.test.ts` checks both. Keep the sections below in order. Write `None` wherever a section does not apply.

### Plan review and decisions

- **Files to review.** Link each deliverable with one sentence on what it covers.
- **Project Manager plan review.** Return the plan for revision before implementation if any check fails.
  1. Can the author reason from first principles, question the existing structure, and show which change addresses the root cause?
  2. Does the design deliver the user's intended outcome? Reject proposals that sacrifice that outcome to satisfy metrics, checklists, or a preferred abstraction.
     Walk through every user story against the prototype screenshots. Check that the user can tell what to do and what happened at each step. Confirm that Section 8 names both a runnable acceptance test and a screenshot-guided real-environment walkthrough for each story.
  3. Check that Section 3 starts from the simplest single model, deletes each mechanism that model makes redundant with proof that no capability is lost, and states for each added mechanism why that model cannot cover it. Return plans that only add layers to a repeatedly fixed area without saying which earlier layers go.
  4. Match every quoted sentence in Section 1 to a scenario. Confirm that Section 3 compares structurally distinct candidates. Check the source evidence for rejecting extension when a plan proposes a parallel structure. For variants sharing a lifecycle, verify the model and type boundaries. Check that Section 8 covers each applicable category and explains each omission in one sentence. Inspect the tests for real fixtures and reject dummy empty casts.
- **Decisions needed.** The Project Manager records routine design choices in the report. Escalate only user-visible behavior or interface changes, root-cause fixes that require a foundation rebuild and multiply the work several times over, or irreversible or external-facing operations. Attach a concrete example or a rendered screenshot for each rule on a user decision card. Write `None` if no card is needed.

### For Workers and reviewers

1. **User goal.** Quote the user's original request verbatim, then state the intended outcome in one or two sentences.
   - **User stories.** For a purely internal change with no user-visible effect, write `None` and explain why in one sentence. For any change to a user-visible interface or interaction, describe concrete journeys in the user's own terms. Include prototype screenshots of the states the user encounters. Cover the following moments across the stories.
     - On first seeing the entry point, what tells the user what it does before they click?
     - Follow a user who opens it out of curiosity and leaves without taking action. Opening and leaving must have no side effects. The current workspace stays open and no unwanted data remains.
     - Trace the user's core task from start to finish alongside their ongoing work. Describe what they see and do as they move between the two.
     - Show how the user knows what to close when finished, what stays open, and where they land when they exit or return.
2. **Current state and history.** Follow `.agents/skills/how/SKILL.md` yourself without spawning subagents. Trace the target code's concepts, runtime flow, ownership, and failure points. Read earlier designs, including deleted documents in git history, and the commits that changed this area.
   - **Original structure and history.** State the original premises, which changes invalidated them, and where patches accumulated, if any. Ask whether the structure itself causes the problem, even when the code looks clean. When the changed area has several earlier fixes, state why each layer exists and which layers this design deletes.
   - **Core concepts.** Identify states, who can write each one, duplicated facts, and missing concepts. List existing concepts and containers with the same lifecycle and identify their shared transitions and ownership rules.
   - **Verified evidence.** Cite `path:line` for each finding. Mark it `[Measured]` and describe how you checked it, or mark it `[Inferred]`.
3. **Reference designs and approach comparison.** Link to 2 to 3 mature products or open-source projects and explain how each solves the same problem. Design documents (`docs/*-design.md`) may name reference products. PR descriptions, commit messages, UI copy, and code comments must not. Compare candidates in a table and recommend one.
   - **Simplest model.** Before comparing architectures, describe the simplest single model that covers every user story. List each existing mechanism in the changed area that this model makes redundant, with evidence that no capability is lost, and delete it in this PR. For each mechanism the design adds beyond that model, explain why the simplest model cannot cover it.
   - **Candidate designs.** Challenge the current architecture. Start with `docs/dependencies.md` and established patterns. Compare at least two structurally distinct designs, including what you would build from day one. If a missing concept or a foundation rebuild would address the cause, include that candidate and flag it under `偏离` in the Worker report. If you extend the current structure, explain why its premises still hold.
   - **Extend existing concepts.** Before proposing a parallel table, role, state machine, or UI container, evaluate extending the existing core concept with a named variant. Reject extension only if you can cite the source (`path:line`) and identify the invariant it would break.
   - **Model boundaries.** Name each variant in the data model and enforce its rules at the type boundary. Share the lifecycle implementation for common transitions. Avoid prompt overrides and scattered conditionals that give one type different meanings.
   - **Design red flags.** Check each candidate against `.agents/skills/architect/references/design-red-flags.md`. Explain how the recommendation avoids each applicable flag. "Two ways to do one task" means competing paths for the same operation. Distinct typed variants can share one lifecycle with a single implementation per operation.
   - **Patch rationale and synthesis.** If recommending a patch, explain why and estimate the root-cause fix. When combining independent designs, identify the base, what you took from the second design, and why.
4. **Performance and bounds.** For caches, snapshots, or growing collections, apply the four `AGENTS.md` rules for invalidation with short failure backoff, one-month caps, stable front-end references, and measured verification. Tabulate each new `src/shared/limits.ts` constant, its value, and the one-month calculation. If there are none, write `None` and explain why.
5. **Cross-vendor and cross-platform unification.** Show how one definition covers every vendor in `src/shared/vendors.ts` and macOS, Windows, and Linux through `src/daemon/platform/index.ts`. Name the single file a future vendor must implement.
6. **Deletions.** List the superseded code paths, docs, and prompt text to delete in this PR, including every mechanism Section 3 marks redundant, so old and new logic never coexist.
7. **Skeleton files.** Give each created or modified file, including tests, one sentence describing its responsibility. Keep signatures in the skeleton.
8. **Verification plan.**
   - **User story coverage.** For each story, identify the runnable acceptance test and the outcome it asserts. Pair it with the real-environment walkthrough in which the reviewer pursues the same goal and chooses each action from the current screenshot.
   - **Acceptance scenarios.** Map every quoted sentence and settled rule to a plain-language scenario using `First`, `Next`, and `User sees`. Tie security and cross-platform boundaries to their actual source contracts. Cover each applicable category below. Give a one-sentence reason for each omission.
     1. Run two consecutive turns in the same conversation.
     2. Restart the daemon mid-operation.
     3. Change state or configuration while work or a notice is queued.
     4. Read `git show origin/main:REVIEW.md`. List every rule whose `Trigger:` matches a changed path and show how the design satisfies each one.
     5. Reopen a closed view with stale cached data. Hold the refresh open to check what appears and verify that an old response cannot overwrite a fresh mutation.
     6. Exercise one month of data with 300 finished Workers, 30,000 messages, and 50,000 step logs.
     7. Cover corrupt formats, half-written records, older-version data, and abnormal vendor CLI events.
     8. Cover every registered vendor and its prompt-cache impact. During a session, append only. Preserve system prompts, tool and MCP lists, and prior messages.
     9. Cover macOS, Windows, and Linux.
     10. Cover wide and narrow desktop layouts, touch mobile, Feishu, the `hub` CLI, and multi-computer mesh.
   - **Real-environment acceptance plan.** Name the environment for each scenario and plan a screen recording or a complete start-to-finish screenshot sequence.
     - Run each executable web portion locally with Playwright against an isolated Bellwood instance using a separate temporary data directory.
     - For every interface or interaction change, give the reviewer a first-time user's goal and starting screen for screenshot-guided exploration alongside the scripted checks. Leave the choice of actions to the reviewer. Plan to capture where the user finds the entry point, how the controls respond, and any difficulty or obstruction.
     - For changes to the native shell, window sizing, native shortcuts, or OS-level interactions, also schedule a serial Computer Use session on the affected platform. Identify the temporary build, isolated data directory, required human approvals, and screenshots that will show the real window from start to finish.
     - Run the real vendor CLI locally after verifying config isolation protects user files. Use a dedicated testbed if the CLI cannot run safely locally. Hand-written fake events and fake CLIs serve only as automated regression tests in cloud CI. When a fake disagrees with the real CLI, correct the fake and add a test in the same PR.
     - Treat prompt-cache preservation as a hard gate. For changes to session prompts, messages, tools, or MCP definitions, compare before and after real-session `TokenUsage.cacheRead` for each affected vendor using the same model and comparable sessions and warm-ups (parsers: `src/daemon/driver/protocol.ts`, `src/vendors/_common/acp/protocol.ts`, and `src/vendors/*/protocol.ts`).
     - Run Feishu, multi-computer mesh, and other desktop app flows on the testbed or with Computer Use.
     - For allowed `not verified` cases, decision cards for unavailable vendors, and parallel review or `slot` scheduling, follow [docs/review-and-merge.md](review-and-merge.md).
   - **Commands and visual checks.** List the exact acceptance test files, `pnpm verify`, the outputs to capture, each planned recording or screenshot sequence, and any anticipated `not verified` items.

## Code skeleton and acceptance tests

Write directly in the target production and test files.

- **Data shapes and migrations.** Define TypeScript interfaces and discriminated unions. For schema changes, add the next numbered `migrations/*.sql` file and update `migrations/manifest.sha256` per [Ledger database](ledger-database.md).
- **Module boundaries and signatures.** Export only public types and functions. Omit private helpers. Give functions full parameter and return types without `any` and the one-line body `throw new Error("Not implemented");`. Update existing callers so type checking passes without changing their runtime behavior.
- **Contracts.** State module invariants at the top of the file. Give exported functions concise `/** */` comments describing observable preconditions and postconditions. Omit internal steps and retain the contracts after implementation per `.agents/skills/no-comments/references/comment-sicko.md`.
- **Acceptance tests.** In the matching `*.test.ts` or `*.test.tsx` files, write runnable assertions for every Section 8 scenario and public contract clause. Use real test databases, contexts, and routers. Forbid dummy empty casts (such as `{} as Context` or `{} as never`), invalid lifecycle call orders, and `it.todo` placeholders.
- **Pre-commit baseline.** Confirm `pnpm typecheck` exits 0. Run `pnpm exec vitest run <test-files>` and verify the baseline above from the assertions. Record the commands and output in the Worker report or PR body.

## Implementation

1. After plan approval and resolution of any decision cards, use the committed design, skeleton, and acceptance tests as the specification. Rerun and record the baseline before editing production code. Tests for this step's unimplemented behavior must fail. In multi-step plans, tests for completed steps and unchanged rules must pass. Stop and report any mismatch.
2. Fill in the skeleton bodies until every acceptance test passes. Never modify, delete, skip, or weaken planning tests, or add parallel modules or duplicate function names. Add internal edge-case tests in separate blocks or files.
3. If a signature, type, contract, acceptance test, or fixture needs to change, stop. Report the conflict and recommendation under `偏离` and `问题` for Project Manager approval.
4. Follow the review policy linked in Section 8 for the local gate, cloud CI wait exceptions, parallel independent reviews, and post-merge evidence delivery.
