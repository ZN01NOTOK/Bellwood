# Bellwood documentation

User guides, active engineering standards, architecture manuals, and release runbooks for Bellwood. Start with [User guides and references](#user-guides-and-references) if you are setting up or operating Bellwood, or [`../AGENTS.md`](../AGENTS.md) and [`../REVIEW.md`](../REVIEW.md) if you are contributing code.

## User guides and references

- [Running Bellwood on Linux](linux.md): Ubuntu user-mode setup, Node 24.12+ and `bubblewrap` configuration, CLI lookup paths, `systemd --user` service management, and remote access.
- [Verification matrix](verification-matrix.md): Commit-bound `8 vendors x 3 platforms` verification status separating live vendor service runs, real-CLI mock-LLM CI, offline driver tests, and unverified gaps.
- [Worker write and read scope](write-scope.md): Write boundaries across protected roots, least-privilege data-directory read and socket isolation, and read-only Worker sandboxes across macOS, Linux, and Windows.
- [Security policy](../SECURITY.md): Supported versions, private vulnerability reporting, local loopback and socket boundaries, OS sandboxes, Computer Use approvals, account mesh, and Feishu guest tiers.
- [Contributing guide](../CONTRIBUTING.md): Bug reports, local setup, mandatory gate commands, and pull request workflow.
- [Naming lineage](#naming-lineage): How `Bellwood`, `agent-hub` / `hub`, and `fusa-*` map across packages, directories, binaries, and environment variables.

## Standards

- [Testing, review, and merge policy](review-and-merge.md): Local verification, `pnpm test:related` selection, layered cloud CI, independent verdicts, conditional prompt-cache gates, `REVIEW.md` updates, merging, and PR body tag sync.
- [Direct dependencies and repository skills](dependencies.md): Direct npm and Cargo dependencies enforced by `src/direct-dependencies.test.ts`, installed `src/web/ui/` primitives, and `pstack` skill update rules.
- [UI standard](ui-standard.md): Thin index to the TypeScript single source of truth (`src/shared/ui-tokens.ts`, `src/shared/ui-rules.ts`), the target look for new parts and moved screens (`src/shared/ui-target.ts`), automated contract guards (`src/web/ui-contract.test.ts`), and `pnpm ui:polish` visual review.
- [UI polish baseline style brief](ui-polish/baseline/style-brief.md): Visual DNA and `S1`–`S6` baseline rules for `pnpm ui:polish` screenshot reviews.

## Architecture and operations

- [Bellwood architecture](architecture.md): Core subsystem reference for Task Graphs left by earlier versions, Router, vendor plugins, external capabilities, account mesh and E2EE relay, and Feishu integration.
- [Ledger database](ledger-database.md): Standalone task groups, the exclusive SQLite file lock, the `migrations/manifest.sha256` completeness check, and upgrade tests on ledgers written by released versions.
- [Packaging, releasing, and relay operations](releasing.md): macOS and Windows desktop packaging, release candidate verification and promotion, rollback procedures, and Cloudflare relay staging/production operations.

## Naming lineage

Three historical naming layers appear intentionally across the repository:

- **Bellwood**: User-facing product brand, web workbench, macOS application bundle (`Bellwood.app`), and release installers (`Bellwood-macos-arm64.dmg` and `Bellwood-windows-x64-setup.exe`).
- **`agent-hub` and `hub`**: Internal `package.json` name, default data directory (`~/.agent-hub`), `AGENT_HUB_*` environment variables, and the `hub` CLI called by Project Managers, Workers, and Router. Kept stable so existing installations upgrade without migrating paths or scripts.
- **`fusa-*`**: Native Windows Rust crates and helper binaries (`fusa-desktop`, `fusa-supervisor`, and `fusa-win-helper` producing `fusa-run.exe`), account-mesh TLS ALPN (`fusa-mesh/1`) and `FUSA_*` relay environment variables, the built-in `fusa-task-graph` skill, and Feishu group markers (`fusa:<deviceId>:pm:<pmId>`).
