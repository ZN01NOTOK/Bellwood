# Bellwood

Cross-platform multi-agent workbench for macOS, Windows, and Linux. **Router** aggregates pending decisions and deliveries across projects and computers, while each project has one **Project Manager (PM)** that dispatches short-lived **Worker** agents (`Pieces`) across multiple model CLIs and an outbound Feishu channel. Internal package names and the default data directory keep `agent-hub` and `hub` for upgrade compatibility; see `docs/README.md` for the naming map and documentation index.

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

- **Fix root causes and subtract first.** Fix defects where wrong state originates. Delete superseded code, docs, prompt text, and tests in the same change so old and new paths do not coexist.
- **Centralize shared rules.** Keep backend and cross-layer thresholds and caps in `src/shared/limits.ts`, web-only UI constants in `src/web/limits.ts`, agent prompts in `src/daemon/prompt.ts`, and vendor launch arguments in `src/vendors/<vendor>/`. Never import `src/shared/limits.ts` from `vitest.config.ts` or `vite.config.ts`.
- **Prefer established libraries.** Use `zustand` for client state, `@tanstack/react-query` for fetching and query caches, Radix and `shadcn/ui` patterns for UI primitives, and `lru-cache` for bounded caches. Check `docs/dependencies.md` before adding a package and update it whenever dependencies change (`src/direct-dependencies.test.ts`).
- **Keep shipped text project-agnostic.** Agent prompts, skills, the review checklist, `hub` help and errors, system notes, and vendor-injected text ship to every user's project. They must hold for any language, toolchain, shell (including Windows PowerShell/cmd), or repo without git or CI (`src/prompt-portability.test.ts`).
- **Follow the UI standard.** Match `src/shared/ui-tokens.ts` and `src/shared/ui-rules.ts` (indexed in `docs/ui-standard.md`, guarded by `src/web/ui-contract.test.ts`). Update tokens or rules first when a new cross-screen pattern is needed.
- **Language and public naming.** Use English for source code comments, Web UI copy, `AGENTS.md`, `REVIEW.md`, `docs/`, commit messages, and PR descriptions; keep `README.zh-CN.md`, Feishu user cards, and agent-user chat or internal prompts in Chinese. Committed `docs/`, PR descriptions, commit messages, UI copy, and code comments must not name third-party reference products.
- **Minimal comments.** Write a concise one-line English comment only for a non-obvious *why* (security invariant, concurrency subtlety, OS or vendor quirk) that types and names cannot express. Do not restate code, add section banners, or cite doc section numbers.
- **Small modules and functions.** Keep modules focused with explicit typed parameters rather than multi-thousand-line factory closures or large shared mutable closures. `src/code-hygiene.test.ts` caps new files at 1,000 lines (including `.swift` and `.rs` under `apps/`), `.ts` functions at 250 lines, and `.tsx` components/functions at 300 lines; legacy oversized entries in `src/code-hygiene.baseline.json` cannot grow.
- **Keep `docs/` to living manuals.** Never commit one-off design logs, PR plans, or walkthrough notes under `docs/`; `src/docs-guard.test.ts` enforces the closed allowlist.

## Caches and state bounds

Every cache, state snapshot, and growing collection must satisfy these rules (guarded by `src/web/selectors-cache.test.ts`, `src/daemon/store/db-cache.test.ts`, and `src/web/sw-rules-cache.test.ts`):

1. **Invalidation.** Invalidate entries promptly when underlying files, configs, or ledger rows change, and clean up session state on exit or deletion. Cache failed or empty lookups only for a short retry backoff (such as `MODEL_CATALOG_RETRY_MS`).
2. **Upper bounds.** Size in-memory collections, API responses, and command output for one month of continuous use (300 finished Workers, 30,000 messages, 50,000 step logs). Put caps in `src/shared/limits.ts` (web-only in `src/web/limits.ts`) and compress large responses.
3. **Stable front-end references.** Selectors and hooks must keep object reference stability when inputs are unchanged so child `memo` boundaries hold.

## Checks and reference docs

- **Local checks:** `pnpm lint`, `pnpm typecheck`, `pnpm test:related` (fast local selector; cloud CI runs the 4-shard full suite), `pnpm verify` (headless workbench smoke, `.agents/skills/verify/SKILL.md`), `src/shared/write-scope.test.ts` (sandbox/write-scope), and `pnpm tester` (resident Feishu/mesh/relay/vendor test bench, `.agents/skills/tester/SKILL.md`). Add new tree-scanning guards to `ALWAYS_RUN_TESTS` in `scripts/test-related.ts`.
- **Repository rules and manuals:** Do not push directly to `main`. Detailed review, verification, and merge reference lives in `REVIEW.md` and `docs/review-and-merge.md`.
- **Repository skills:** `.agents/skills/` is the canonical skill directory (`.claude/skills` symlinks to `../.agents/skills`). Preserve Bellwood-specific `bellwood-orchestration/`, `verify/`, and `tester/` when updating upstream `pstack` (`docs/dependencies.md#repository-skills-pstack`).
