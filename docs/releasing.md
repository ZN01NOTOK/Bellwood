# Packaging, releasing, and relay operations

Build, signing, release promotion, rollback, and public relay operations for Bellwood.

## macOS packaging

Bellwood's macOS desktop shell (`apps/macos/`) is a native Swift application (`AppKit`, `WKWebView`, `UserNotifications`) supervised through `apps/desktop/contract.json`. `scripts/build-mac-app.sh` supports two modes:

- **Source mode (`pnpm app:mac` or `bash scripts/build-mac-app.sh [--install]`)**: Builds a `< 5 MB` `build/Bellwood.app` whose `Info.plist` points `AgentHubRepoDir` and `AgentHubNodePath` at the local checkout and Node binary (`AGENT_HUB_REPO_DIR` and `AGENT_HUB_NODE` override at runtime), preserving hot `hub self-reload [--build]` (`exit 75`).
- **Standalone distribution mode (`bash scripts/build-mac-app.sh --dist`)**: Stages an Apple silicon (`arm64`) runtime into `Bellwood.app/Contents/Resources/runtime` via `scripts/stage-mac-runtime.ts` and `scripts/stage-runtime-common.ts` (stripped Node 24 LTS, `npm`/`npx`, `dist/web`, `src/`, `migrations/`, `apps/desktop/contract.json`, production `node_modules`, and a SHA-256 runtime manifest). Outputs `build/dist/Bellwood_<version>_arm64-unsigned-preview.dmg` (or signed name) and `.sha256` without touching `/Applications`.

### Supervision and `--self-test`

`DaemonSupervisor.swift` starts or attaches to the loopback daemon, authenticates `WKWebView` via `state/ui-token` (`POST /auth`), bridges native file dialogs, Dock badges, menu-bar status, and `caffeinate` sleep inhibition. `Bellwood.app/Contents/MacOS/AgentHub --self-test` runs the bundled daemon in a temp data directory under `env -i` (no system `node` on `PATH`), verifies Node, `npm`, `401`/`200` health checks, `hub` CLI execution, and `SIGTERM` shutdown, printing `[fusa-self-test] PASS`.

### Code signing, notarization, and DMG format

`scripts/build-mac-app.sh --dist` signs inner Mach-O binaries first (bundled `node` with `apps/macos/node.entitlements`, no `get-task-allow`) and the outer `.app` bundle last without `--deep`, verified with `codesign --verify --deep --strict`:

| Variable | Default | Purpose |
| --- | --- | --- |
| `MAC_SIGN_IDENTITY` | `-` (ad-hoc) | Set to `Developer ID Application: ...` to enable `--options runtime --timestamp`, sign the DMG, and drop `-unsigned-preview`. |
| `MAC_NODE_ENTITLEMENTS` | `apps/macos/node.entitlements` | Hardened-runtime entitlements for the bundled Node binary. |
| `MAC_APP_ENTITLEMENTS` | unset | Optional entitlements plist for the outer Swift binary. |
| `MAC_NOTARY_PROFILE` | unset | `xcrun notarytool` keychain profile; notarizes and staples with a Developer ID identity. |

`hdiutil create -srcfolder <staging> -fs HFS+ -format ULMO` packs an LZMA-compressed DMG enforced under the `60 MiB` `DMG_BUDGET_MIB` cap in `.github/workflows/mac-desktop.yml` (avoiding `hdiutil makehybrid`, which mutates `FinderInfo` xattrs and breaks `codesign --strict`).

### In-app update check

- `src/daemon/update-checker.ts` polls `https://api.github.com/repos/ZN01NOTOK/Bellwood/releases/latest` at most once per `UPDATE_CHECK_TTL_MS` (retrying errors after `UPDATE_CHECK_RETRY_MS`, capped at `UPDATE_RELEASE_MAX_BYTES`) and serves `GET /api/update` (`POST /api/update/check` forces a refresh). Only non-draft, non-prerelease `vX.Y.Z` releases count, using the fixed asset names `Bellwood-macos-arm64.dmg` and `Bellwood-windows-x64-setup.exe` (`RELEASE_INSTALLER_FILES` in `src/shared/update.ts`).
- Packaged runtimes have no `.git` next to `package.json` (`bundled`) and show the sidebar `Update` reminder and download button in **Settings -> General**; source checkouts only display status. `AGENT_HUB_UPDATE_RELEASE_URL` (loopback HTTP only) and `AGENT_HUB_UPDATE_INSTALL_KIND` support offline tests.
- `src/web/preload-recovery.ts` converts a `vite:preloadError` after an upgrade into a single page reload per build and chunk pair in `sessionStorage`.

### Progress build of the new desktop

`pnpm build:desktop-progress` writes a web app to `dist/web` that can open the finished screens of the new desktop. It is for a source checkout on the owner's own computer and is never released: every workflow and installer runs `pnpm build`, which leaves the entry out, and `pnpm verify` fails when a normal build holds it.

1. Update the checkout to merged `main` and run `pnpm build:desktop-progress`.
2. Restart the daemon with `hub self-reload`, or start it with `node src/daemon/main.ts`. `pnpm start`, `pnpm build`, `hub self-reload --build`, and `scripts/build-mac-app.sh --build-web` build the normal app over it, so run step 1 again after any of them.
3. Reload the window. **Settings -> General** shows **New desktop** on both desktops once a `screens.ts` under `src/web/next/` lists a finished screen. The choice lasts for that window only, and the same switch ends it. A screen that cannot open Settings offers **Back to current desktop** instead: signed out, failed, or loading for more than a few seconds.

A page decides between the phone and the desktop shell once, when it loads with the new desktop chosen. A keyboard, a split view, or a fold does not change it until the next load, and an automatic reload waits while it would open the other shell.

## Windows packaging

Bellwood runs natively on Windows x64 (`Windows 10 1809+`, with `Windows 11 24H2+` recommended for outer MXC read-only containers) without WSL 2 or administrator privileges (`apps/windows/` and `src/daemon/platform/win32/`). See [Worker write and read scope](write-scope.md#windows-fusa-win-helper-fusa-runexe) for NTFS ACL, restricted-token, and MXC sandbox details.

- **Three Rust crates (`apps/windows/crates/`)**:
  - `fusa-desktop`: Tauri 2 desktop shell (`tauri-plugin-single-instance`, dialog, opener, system tray; closing hides to tray and `Quit Bellwood` tears down the daemon and child process trees).
  - `fusa-supervisor`: Shares `apps/desktop/contract.json` (`reloadExitCode = 75`), verifies the bundled Node 24 LTS SHA-256 manifest, refreshes live `HKLM`/`HKCU` `Path` via `winreg`, probes loopback health via `ureq`, inhibits idle sleep via `SetThreadExecutionState`, and rotates logs.
  - `fusa-win-helper`: Builds `fusa-run.exe` (Job Object, restricted token, and NTFS/pipe ACL helper) and `hub.exe` (native `run\bin\hub.exe` shim avoiding `.cmd` quoting issues).
- **Named pipes, file locks, and cross-volume worktrees**: `hub` and `admin` sockets map to per-data-dir named pipes (`\\.\pipe\...` via SHA-256); worktree cleanup uses Win32 Restart Manager (`RmStartSession`/`RmGetList`) to report lingering handles. When a repository lives on a different drive from `dataDir`, `src/daemon/platform/win32/worktree-roots.ts` places worktrees under `<drive>:\.fusa-wt\<dataDirHash8>\` and adds that root to `WriteScope.protectedRoots`.
- **Installer and CI**: `scripts/stage-win-runtime.ts` stages Node 24 LTS, `npm.cmd`/`npx.cmd`, `fusa-run.exe`, `hub.exe`, and the daemon bundle into `apps/windows/crates/fusa-desktop/staged-runtime`, packed by `@tauri-apps/cli` into an NSIS installer (`Bellwood_<version>_x64-setup-unsigned-preview.exe`). `.github/workflows/windows.yml` runs unit and real NTFS/Job/ACL integration tests; `.github/workflows/windows-desktop.yml` builds the installer and runs `fusa-desktop.exe --self-test`.

## Releasing

### Ship a release candidate

1. Open a pull request that sets the new version in `package.json`, `apps/windows/Cargo.toml`, and `apps/windows/crates/fusa-desktop/tauri.conf.json`, updates the supported series in `SECURITY.md` when the minor version changes, updates `docs/verification-matrix.json` (`releaseVersion`, `commit`, `recordedAt`, and any ingested `pnpm tester` run) followed by `node scripts/verification-matrix.ts render --write` and `node scripts/verification-matrix.ts check --verify-runs` (when verifying CI run URLs online), and adds a `## vX.Y.Z` section at the top of `CHANGELOG.md` with Chinese bullets and an `### English` subsection. The `plan release` check fails until all of that agrees.
2. After the pull request merges, tag the merged commit: `git fetch origin main && git tag vX.Y.Z-rc.1 origin/main && git push origin vX.Y.Z-rc.1`.
3. `.github/workflows/release.yml` runs `check`, `windows`, `macos`, `smoke (pnpm verify)`, and both installer builds on the tagged commit. When all of them pass, `assemble` attests the installers and `publish candidate` publishes a prerelease. The prerelease never reaches `releases/latest`, the README download links, or the in-app update reminder.
4. When a job fails, nothing publishes. Fix the cause on `main` and push `vX.Y.Z-rc.N+1`. Do not rerun a failed job to get past a flaky test.

### Accept the candidate

On a real Apple silicon Mac and a real Windows x64 machine that run the previous formal release with real projects:

1. Download the installer and its `.sha256` from the prerelease page, check the checksum, and run `gh attestation verify <installer> -R ZN01NOTOK/Bellwood`. It must name `release.yml` and the candidate tag.
2. Install over the previous version and open Bellwood.
3. The candidate passes when the app starts, existing projects and conversations open, and, for a release that adds migrations, a new `hub.sqlite.bak-<schema version>-<time>` appears in `~/.agent-hub/state/`.

### Promote the candidate

1. Tag the candidate's commit: `git tag vX.Y.Z vX.Y.Z-rc.N && git push origin vX.Y.Z`.
2. `plan release` returns a promote plan, and `promote candidate` downloads the newest candidate's assets, checks every `.sha256` and the provenance attestation from `release.yml` for `refs/tags/vX.Y.Z-rc.N` at the tagged commit (`--source-digest`), and publishes them as the latest release. Nothing is rebuilt.
3. Add the released ledger sample: `node scripts/release-db-fixture.ts vX.Y.Z`, then commit it through a pull request.

### Rehearse without publishing

- `gh workflow run release.yml --ref <branch> -f tag=vX.Y.Z-rc.99` runs every gate and build of a candidate. `plan release` warns when the commit is not on `main`, `assemble` skips the attestation, and `publish candidate` prints each `gh` write prefixed with `[dry-run]`.
- `node scripts/release-assets.ts plan --tag <tag>` prints the plan for any tag from a local checkout, using read-only `gh api` and `git ls-remote` calls.

### Yank a bad formal release

1. Run `node scripts/release-assets.ts yank --tag vX.Y.Z --dry-run` and read the two edits it prints.
2. Run it again without `--dry-run`, with `gh` logged in as a maintainer. It marks `vX.Y.Z` as a prerelease that is not latest, marks the highest remaining formal release as latest, and checks that `releases/latest` returns it. The README links and the in-app update reminder fall back at once. Assets and tags stay in place.
3. Ship the fix as a new patch version through a candidate.

### Restore after a bad upgrade

A user who already installed the bad version and must go back loses every change made since the upgrade:

1. Quit Bellwood.
2. Install the previous version from its release page, such as `https://github.com/ZN01NOTOK/Bellwood/releases/tag/vX.Y.Z`.
3. In `~/.agent-hub/state/` (`%USERPROFILE%\.agent-hub\state\` on Windows, or `$AGENT_HUB_HOME/state/` when set), move `hub.sqlite`, `hub.sqlite-wal`, and `hub.sqlite-shm` into another folder.
4. Copy the newest `hub.sqlite.bak-<schema version>-<time>` to `hub.sqlite`. The schema version in the name is the one the previous version used, and the upgrade wrote this backup right before it migrated.
5. Open Bellwood. Without step 4, the previous version refuses to start because the ledger is newer than its migrations.

## Relay operations

The public blind E2EE relay (`https://bellwood-relay.bellwood-mesh.workers.dev`, `MESH_DEFAULT_RELAY_URL` in `src/shared/limits.ts`) runs on Cloudflare Workers and SQLite-backed Durable Objects (`RelayAccountObject` in `src/relay/cloudflare/worker.ts`).

### Environments and health contract

| Environment | Worker name | Origin | Wrangler command | Purpose |
| --- | --- | --- | --- | --- |
| Staging | `bellwood-relay-staging` | `https://bellwood-relay-staging.bellwood-mesh.workers.dev` | `pnpm exec wrangler deploy --env staging` | Automated post-merge deploy and live smoke check |
| Production | `bellwood-relay` | `https://bellwood-relay.bellwood-mesh.workers.dev` | `pnpm exec wrangler deploy --env=""` | Default public relay served to Bellwood users |

Both Cloudflare and Node relays expose `GET /health` and `HEAD /health` (`Cache-Control: no-store`) returning `{ ok: true, service: "bellwood-relay", protocolVersion, buildSha, versionId, deployedAt }`. `buildSha` comes from `--var BUILD_SHA:$GITHUB_SHA` (falling back to `VERSION_METADATA.tag`) and travels with Worker Version snapshots across rollbacks; `protocolVersion` matches `RELAY_PROTOCOL_VERSION` (`src/relay/protocol.ts`).

### Pipeline (`.github/workflows/relay.yml`) and `scripts/relay-smoke.ts`

- **`pull_request` to `main`**: Runs `check` (`pnpm typecheck`, Cloudflare workerd tests, Node relay/smoke/workflow tests, `wrangler deploy --dry-run` for production and staging); never deploys.
- **`push` to `main`**: Runs `check` -> `deploy-staging` + `node scripts/relay-smoke.ts --expect-sha`.
- **`workflow_dispatch`**: Supports `check-only`, `deploy-staging`, `deploy-production` (`main` only, gated by `production` Environment approval), and `rollback-production` (`main` only, gated by `production` Environment approval).
- **`scripts/relay-smoke.ts` verifies**: (1) `GET /health` returns `200` with matching `service`, `protocolVersion`, and optional `--expect-sha`; (2) `HEAD /health` returns `200`; (3) `GET /v1/nope` -> `404`, non-WS control GET -> `426`, `POST /v1/register` `{}` -> `400`; (4) real `wss://` control handshake with Ed25519 `hello` returns `unknown_device` (`1008`); (5) unpaired `wss://` channel closes with `1008`.

### One-time setup and production deploy

1. **Cloudflare and GitHub secrets**: Create a Cloudflare Workers edit token (`Workers Scripts: Edit`, `Account Settings: Read`), copy the Account ID, and configure `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` in both `staging` and `production` GitHub Environments (with required reviewers and `main`-only branch restriction on `production`; optional `RELAY_STAGING_URL` on `staging`). Configure external uptime polling on `GET https://bellwood-relay.bellwood-mesh.workers.dev/health`.
2. **Deploy to production**: Wait for `main` `deploy-staging` to pass and confirm staging `/health` matches the commit SHA. Verify backward compatibility with released clients and existing `RelayAccountRecord` SQLite state in `normalizeRecord` (`src/relay/core.ts`). Trigger `gh workflow run relay.yml --ref main -f target=deploy-production`, approve the `production` prompt after staging passes, and confirm production `/health` reports the new `buildSha` and `versionId`.

### Rollback runbook

> [!CAUTION]
> `wrangler rollback` reverts Worker code, `[vars]`, and `VERSION_METADATA` across 100% of traffic, **but does not revert persisted Durable Object SQLite data or `[[migrations]]` schema changes**. Roll back only when the target version remains compatible with current SQLite records; breaking schema changes must roll forward.

- **GitHub Actions (recommended)**: Run `Actions -> relay -> Run workflow` on `main` with `target = rollback-production`, optional `rollback_version_id` (blank rolls back to the previous stable version), and `rollback_reason`, approve `production`, and verify `scripts/relay-smoke.ts` passes.
- **Emergency Wrangler CLI**: Authenticate (`pnpm exec wrangler login` or export `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`), inspect with `pnpm exec wrangler deployments list --env=""` / `versions list --env=""`, run `pnpm exec wrangler rollback --env="" [<version-id>] --yes --message "Incident rollback: <reason>"`, verify with `node scripts/relay-smoke.ts --url https://bellwood-relay.bellwood-mesh.workers.dev`, and revert the faulty commit on `main`.
