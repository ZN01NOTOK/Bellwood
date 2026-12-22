# Bellwood

Cross-platform multi-agent workbench for macOS, Windows, and Linux. **Router** aggregates pending decisions and deliveries across projects and computers, while each project has one **Project Manager (PM)** that dispatches short-lived **Worker** agents across multiple model CLIs and an outbound Feishu channel. Internal package names and the default data directory keep `agent-hub` and `hub` for upgrade compatibility; see `docs/README.md` for the naming map and documentation index.

## Directory layout

- `src/daemon/`: Local daemon, SQLite ledger, Task Graph scheduler, HTTP and WebSocket servers, Feishu persistent WebSocket channel, OS sandboxes, and vendor config sync.
- `src/vendors/`: Vendor CLI drivers, protocol adapters, model catalogs, and config sync modules.
- `src/web/`: React workbench and UI component primitives in `src/web/ui/`.
- `src/hub/` and `src/feishu/`: `hub` CLI called by agents and the terminal Feishu setup tool.
- `src/mesh/` and `src/relay/`: Account login and device CLI in `src/mesh/`, device trust, mutual TLS, and Feishu hub leases in `src/daemon/mesh/`, and Node and Cloudflare relays in `src/relay/`.
- `src/shared/`: Shared types, numeric limits in `limits.ts`, pixel art assets, and pure functions.
- `apps/`: Desktop supervisor contract in `desktop/`, native macOS Swift shell in `macos/`, and Windows Rust and Tauri shell plus sandbox helpers in `windows/`.
- `migrations/`: Ordered SQLite schema migrations and `manifest.sha256` checked at startup (`docs/ledger-database.md`).
- `test/tester/`: Resident-bench AI tester runner, flow catalog, vendor readiness probe, Feishu driver, and `remote-command.sh` (`.agents/skills/tester/SKILL.md`).

## Engineering standards

- **Subtract first.** Delete superseded code, docs, prompt text, and tests in the same change so old and new paths do not coexist.
  The desktop UI migration may keep one rollback path behind a single release gate through the first stable release with the new desktop as default. Switch the entire desktop, including Settings, together. Limit changes to the outgoing desktop to fixes and the temporary migration entry. Only the private progress build may expose completed screens before the full switch. Every available action must pass failure and retry checks. Remove the gate and desktop-only code, styles, tests and rules before the next release, or revert the default and document the blocking failure. Retain only verified mobile dependencies and shared behavior. Mobile keeps its existing presentation. New desktop views must use the registered target exports in ui-target.ts. No view may mix presentations or increase the legacy baseline.
- **Centralize shared rules.** Keep backend and cross-layer thresholds and caps in `src/shared/limits.ts`, web-only UI constants in `src/web/limits.ts`, agent prompts in `src/daemon/prompt.ts`, and vendor launch arguments in `src/vendors/<vendor>/`.
- **Prefer established libraries.** Use `zustand` for client state, `@tanstack/react-query` for fetching and query caches, Radix and `shadcn/ui` patterns for UI primitives, and `lru-cache` for bounded caches. Check `docs/dependencies.md` (the direct-dependency list) before adding a package, and update it whenever dependencies change, not only when manifest files change; `src/direct-dependencies.test.ts` checks it against the manifests.
- **Keep shipped text project-agnostic.** Agent prompts, skills, the review checklist, `hub` help and errors, system notes, and vendor-injected text ship to every user's project, so they must hold for any language, toolchain, shell (including Windows PowerShell/cmd), or repo without git or CI; `src/prompt-portability.test.ts` enforces it.
- **Follow the UI standard.** `src/web/ui-contract.test.ts` enforces `src/shared/ui-tokens.ts` and `src/shared/ui-rules.ts` (indexed in `docs/ui-standard.md`). Update tokens or rules first when a new cross-screen pattern is needed. For the new desktop, use only the named target and shared exports registered in `UI_PART_EXPORTS` from their `UI_PARTS` files in `src/shared/ui-target.ts`. Pending names and files confer no access. Follow the approved originals and record gaps before adding any visual treatment.
- **Language and public naming.** Use English for source code comments, Web UI copy, `AGENTS.md`, `REVIEW.md`, `docs/`, commit messages, and PR descriptions; keep `README.zh-CN.md`, Feishu user cards, and agent-user chat or internal prompts in Chinese. Committed `docs/`, PR descriptions, commit messages, UI copy, and code comments must not name third-party reference products.
- **Minimal comments.** Write a concise one-line English comment only for a non-obvious *why* (security invariant, concurrency subtlety, OS or vendor quirk) that types and names cannot express. Do not restate code or cite doc section numbers; `src/code-hygiene.test.ts` rejects banners, `docs/` and milestone references, and non-English comments.
- **Small modules and functions.** `src/code-hygiene.test.ts` enforces file and function line caps and the non-growing legacy baseline.
- **Keep `docs/` to living manuals.** `src/docs-guard.test.ts` enforces the closed allowlist, so one-off design logs, PR plans, and walkthrough notes cannot live there.

## Caches and state bounds

Every cache, state snapshot, and growing collection must satisfy these rules (guarded by `src/web/selectors-cache.test.ts`, `src/daemon/store/db-cache.test.ts`, and `src/web/sw-rules-cache.test.ts`):

1. **Invalidation.** Invalidate entries promptly when underlying files, configs, or ledger rows change, and clean up session state on exit or deletion. Cache failed or empty lookups only for a short retry backoff (such as `MODEL_CATALOG_RETRY_MS`).
2. **Upper bounds.** Size in-memory collections, API responses, and command output for one month of continuous use (300 finished Workers, 30,000 messages, 50,000 step logs). Put caps in `src/shared/limits.ts` (web-only in `src/web/limits.ts`) and compress large responses.
3. **Stable front-end references.** Selectors and hooks must keep object reference stability when inputs are unchanged so child `memo` boundaries hold.

## Checks and reference docs

- **Worker test scope.** After checking out the actual working branch or existing PR head and before editing, record the full `git rev-parse HEAD` once per round. For a PR to `main` with confirmed full CI, run `pnpm test:related --worker-start=<recorded-sha> --full-ci-base=main`. Otherwise use plain `pnpm test:related`, including for stacked PRs targeting other branches. See [local verification](docs/review-and-merge.md#local-verification).
- **Local checks:** `pnpm lint`, `pnpm typecheck`, `pnpm test:related` (fast local selector, with the 4-shard full suite on PRs to `main`), `pnpm verify` (headless workbench smoke, `.agents/skills/verify/SKILL.md`), `src/shared/write-scope.test.ts` (sandbox/write-scope), and `pnpm tester` (resident Feishu/mesh/relay/vendor test bench, `.agents/skills/tester/SKILL.md`). `scripts/test-related.test.ts` fails when a test that scans the repo tree is registered in neither `ALWAYS_RUN_TESTS` (`scripts/test-related.ts`) nor `SCOPED_SOURCE_GUARDS` (`scripts/local-gate-select.ts`).
- **Review and merge:** changes reach `main` only through PRs (branch protection); the rules live in `REVIEW.md` and `docs/review-and-merge.md`.
- **Repository skills:** `.agents/skills/` is the canonical skill directory (`.claude/skills` symlinks to `../.agents/skills`). Preserve Bellwood-specific `verify/` and `tester/` when updating upstream `pstack` (`docs/dependencies.md#repository-skills-pstack`).
