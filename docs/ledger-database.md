# Ledger database

> Snapshot: 2026-11-22 (commit `5c426864`)

The daemon keeps all of its state in one SQLite file, `state/hub.sqlite` under the data directory. This page covers who may open that file, how schema migrations stay complete, and how upgrades from released versions are tested.

## The daemon owns the file

`openStore()` in `src/daemon/store/open.ts` opens the ledger with `PRAGMA locking_mode = EXCLUSIVE` and holds the lock until shutdown. No other process can read or write the file while the daemon runs.

The lock exists because `node:sqlite` is synchronous. When another process holds a write lock, every daemon write waits for it on the event loop, up to `DB_BUSY_TIMEOUT_MS` (5 seconds), and every HTTP request, WebSocket frame, and timer waits too. With a foreign 850 ms write lock, `GET /api/health` took about 800 ms. With the exclusive lock, the foreign process gets `database is locked` and the daemon never waits.

The lock has costs:

- A process that has the ledger open when the daemon starts blocks startup. The daemon waits up to 5 seconds, then exits with `ledger_locked` and names the file. Close the other program and start again.
- To read live data without stopping the daemon, copy `hub.sqlite` together with any `hub.sqlite-wal` and `hub.sqlite-shm` into a writable temp directory and query the copy; the newest rows live in the `-wal` file until a checkpoint, so `immutable=1` or a copy without it misses them. Copy again if the copy reports corruption, which happens when a checkpoint lands mid-copy. Read-only Workers get this instruction in their prompt. Otherwise stop the daemon first. The `hub.sqlite.bak-*` files are not live: the daemon writes one only before it runs migrations or rebuilds the file for `auto_vacuum`, so the newest one shows the ledger as it was before the last upgrade.
- End-to-end tests read the ledger and add triggers to it while the daemon runs, so `test/e2e/harness.ts` sets `AGENT_HUB_DB_SHARED_ACCESS=1`. Smoke scripts that call `startDaemon()` in-process get the same variable from `smokeDaemonEnv()` in `test/smoke/kit.ts`, and `test/smoke/ledger-access.test.ts` fails if one does not use it. With that variable the daemon opens the file in normal locking mode, and a foreign write lock stalls it again.

## Migrations and their manifest

`migrations/` holds numbered SQL files, `0001_init.sql` to the latest, and `manifest.sha256`. Each manifest line has the SHA-256 of one migration and its file name, in version order. It is the format `shasum -a 256` prints and `shasum -a 256 -c` checks.

Before `migrate()` runs anything, `loadMigrations()` checks the whole directory against the manifest. A missing file, an unlisted file, a renumbered or duplicated version, a gap, or changed file content stops startup, and no migration runs. Without this check, a package that lost `0044_capability_scopes.sql` upgraded a v0.2.0 ledger to version 47, skipped 0044 for good, and the daemon then failed on `no such table: router_capability_policies`.

To add a migration:

1. Run `node scripts/migration-claims.ts --next` from the repository root.
2. Write `migrations/<next version>_<name>.sql` with the printed number.
3. From `migrations/`, run `shasum -a 256 <file> >> manifest.sha256`. If you skip this step, the startup error prints the exact line to append.
4. If you edit the migration again before it merges, replace its line with a new checksum.

If two open PRs claim the same version, the `migration-claims` check fails on the PR with the higher PR number. It names the other PR and the next free version. Renumber the migration and update its manifest entry. If a lower migration number is still waiting to merge, the manifest check requires that migration to land first. Never edit, rename, or renumber a migration that is already on `main`: ledgers that ran the old file never run it again. Add a new migration instead.

### Triggers built from code

A trigger whose condition is defined in TypeScript, such as the step slot admission built from `HOLDS_SLOT_SQL`, is installed by the ledger each time it opens and is named with the `code_` prefix (`CODE_TRIGGER_PREFIX`). Before `migrate()` applies any migration it drops every `code_*` trigger, because SQLite refuses to rebuild a table that a trigger body reads, and older migrations rebuild `messages`, `workers`, and the task graph tables. Migration files may create triggers only when the trigger body reads tables that no earlier migration rebuilds.

### Project Manager triggers

The `triggers` table holds the Project Managers' `hub trigger` rules. The clock and external command runner reads its rules at startup and on ledger changes. Internal rules store structured conditions in `trigger_events`. Their bounded `trigger_event_runs` history identifies a result by rule, revision, event kind and source ID. Use `hub trigger show <id>` to inspect the rule and its recent results.

Periodic maintenance removes run details older than seven days, including those of paused and idle rules. A late reservation keeps its compact receipt until the rule's rolling hour ends. Each PM can queue up to 20 independent internal reminders per rolling hour. The queue transaction records the original message ID once in `trigger_event_wakes`, including for a bundle. Replacing a queued bundle keeps that reservation. Deleting a rule or archiving the PM preserves the quota. Permanent PM deletion removes its reservations.

Before submitting `--event`, `hub trigger test` or `hub worker start --confirm-start`, the CLI checks that PM status reports `workCapabilities.version` equal to 1 and `workCapabilities.triggerEvents` equal to true. Never retry an event as an `--on` command. Changing between these sources requires a new rule.

To disable internal events, restart a compatible daemon with `AGENT_HUB_DISABLE_TRIGGER_EVENTS=1`. Startup pauses enabled event rules. They remain available for inspection and removal. Clocks and external commands keep working. Clear the setting and restart before manually resuming rules. Removing rules leaves the schema version unchanged.

Try `hub trigger test --event report --status done --serial 3` before saving a rule. The preview checks bounded history without executing scripts or delivering messages. Missing history can leave the result unknown. For a saved rule use `hub trigger test <id> --group-id <group>`. On edit, specifying `--event` replaces the full condition including filters, delivery and check command. Omit it to change just the name, limits or reminder text. Resuming a rule leaves events from the pause undelivered.

### Cross-device Router config metadata (`router_sync_meta`)

`router_sync_meta` (`0073_router_sync_meta.sql`, bounded to at most 2 rows: `settings` and `capabilities`) stores monotonic Lamport `(rev, writer)` causal stamps for cross-device Router configuration sync (`src/daemon/ledger/router-sync-meta.ts`). On first read/write after upgrade, domains with existing non-default data initialize to `(1, selfDeviceId)` while default/empty domains initialize to `(0, "")` so unconfigured computers never overwrite configured peers; subsequent local edits increment `rev` atomically inside the SQLite write transaction.

## Upgrade tests with released ledgers

`test/fixtures/release-db/<tag>.sqlite.gz` holds a ledger that a released version really wrote. `scripts/release-db-fixture.ts` extracts the tag with `git archive` and starts that tag's daemon through that tag's e2e harness and fake vendor CLI. It then creates a project, chats with two PMs through the released API, and gzips the database the daemon leaves after a clean shutdown.

`test/e2e/release-upgrade.test.ts` runs in CI on every pull request. It runs the same checks on one more sample, which `captureSampleLedger()` from the same script writes with the working tree's daemon. That sample is already at the latest version, as the sample of a release without new migrations will be. For each sample, the test starts the current daemon on a copy and checks these results:

- If the sample is older than the latest migration, the daemon backs it up once, and the backup opens at the old `user_version`. A sample at the latest version gets no backup.
- The upgraded ledger reaches the latest version, passes `integrity_check` and `foreign_key_check`, and has exactly the schema of a fresh install.
- The API still serves the sample PMs, project, and replies, can archive and unarchive an old PM, and can create a PM and finish a chat turn.

After you tag a release, add its sample:

```sh
node scripts/release-db-fixture.ts vX.Y.Z
```

Commit the new `test/fixtures/release-db/vX.Y.Z.sqlite.gz` without changing older samples.

## Standalone task groups

A task group belongs to one PM on one device. Names can repeat. Use the returned numeric ID to continue work. Each start below takes its own task description on standard input.

```text
hub worker start --title "Implement" --new-group "Export" --include 78 --request-id export-01 --stdin
hub worker start --title "Check" --group-id 12 --stdin
hub group show --name "Export"
hub group show 12
hub group show 12 --history
hub group show 12 --worker 78
hub group show 12 --message 501
hub group set 19 --add 85 --from 12
hub group set 12 --name "Export v2"
hub group set 19 --remove 85
```

The CLI generates a request ID for grouped starts and group creation. After a lost response, repeat the same request with the original ID on the same device and PM, even after session handover. Changing the operation or any nested argument causes a conflict. A fresh ID starts a separate job. Receipts stay with their owning records. A replay checks current access and returns the original IDs without repeating workspace probes, even if the Worker has moved.

Graph Workers cannot join a group. Upgrade preserves evidence from retained steps, linked sandbox approvals, graph-specific actions, PM completion reports and Worker handoff or decision messages. Later graph cleanup keeps this evidence. When all evidence was lost before upgrade, the PM can still explicitly select a visible task in the same project by Worker ID. Its past membership stays unknown. An old label such as `--group 12` remains a string. Explicitly adding that Worker to a numbered group records its old label in the join event and retires the label. Removing the Worker leaves it ungrouped. Neither operation changes roles, execution, permissions, completion times or workspaces.

An open join interval is the current membership. Reports link to the original PM message and distinguish unknown historical membership from an explicitly ungrouped report. A reviewer's reported verdict and commit are claims about that version. Version-bound independent reviews also record whether Bellwood verified them (`reviewFact`). Finishing a Worker does not verify a review or deliver a group. Worker conversation cleanup can remove the underlying working transcript while leaving the PM report readable.

Check the target device's `workCapabilities` in PM status or the state snapshot. In version 1, `review` is true, while `takeover` and `resourceClaims` are independently gated and currently false. Treat missing flags as unavailable. Never drop protection fields to retry. Desktop Work sends `window` queries only when the snapshot advertises both `groups` and `windows`. Earlier devices use the existing completed list and Worker view.

Use the target device's `workCapabilities.groups` and authenticated `GET /api/pms/:id/task-groups`. Search with `name` or open a numeric `groupId`. With an ID, choose at most one of `section=active`, `section=history`, `history=true` (events), `workerId` (a current member's reports) or `messageId` (a report's original text). Former members' reports are accessible by ID only when recorded in that group. Follow `next` as `cursor` with the same filters until null, even after an empty page. Concatenate original text chunks in order. A changed membership or ending invalidates section cursors with HTTP 409. Restart that section from its first page. Invalid cursors, including those from an earlier daemon process, return HTTP 400. Invalidate both groups and refresh current membership on `project.updated` carrying `taskGroupsChanged`.

The state snapshot lists at most 50 pending questions, 50 sandbox approvals and 50 app approvals per device. `waitingCoverage` says which of the three lists was cut. Only when it is present, read a project's full set from authenticated `GET /api/pms/:id/pending-cards?view=waiting`, following `next` as `cursor` until null. Rows are identified by `origin` and that source's ID, because a question or approval keeps waiting after its chat message is gone. Offer only the `decisions` listed on an app approval. Without its chat message that is `deny` alone, because the receipt that stops a grant from being lost or sent twice is stored on the message. An `allow` sent anyway while a native request waits fails with HTTP 409 and leaves the approval pending. Restart from the first page after HTTP 400 for a cursor, a daemon restart, or a change to this project's cards newer than the page's `seq`. Approvals without a message announce themselves through `project.updated` carrying `waitingCardsChanged.pmId`, or `worker.ended` when their Worker ends. All other cards use their message, Router item or graph change. HTTP 409 means the project exceeds the card cap, so the pages already read are incomplete. Without `view`, the request returns a plain array of message-backed cards.
