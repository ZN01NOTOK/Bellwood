# Verification matrix

> Snapshot: 2026-12-09 (commit `5acaf1be`)

Commit-bound verification status for Bellwood **v0.6.0** across all 8 registered agent CLIs and 3 platforms. Generated from [`docs/verification-matrix.json`](verification-matrix.json); do not edit by hand.

## Verification tiers

| Tier | Meaning |
| --- | --- |
| `live_service` | Real vendor CLI completed a real upstream model turn recorded for this commit. |
| `real_cli_mock_llm` | Real vendor CLI ran end-to-end against Bellwood's loopback mock LLM server (non-live model backend) on this commit. |
| `fake_cli_offline` | Covered by fake CLI smoke or offline driver protocol and contract unit tests recorded on this platform for this commit. |
| `unverified` | No real-CLI or platform-specific vendor driver test run was recorded on this platform for this commit. |
| `not_applicable` | This vendor CLI does not support or ship on this platform. |

## Configured verification surfaces

Static workflows and benches configured in the repository (having a configured surface does not prove it ran on this commit; see recorded runs below).

| Surface | Platform | CLI | Model backend | Workflow or command | Scope |
| --- | --- | --- | --- | --- | --- |
| PR check and verify-smoke | `linux` | `fake` | `fake` | `.github/workflows/check.yml` | Ubuntu 4-shard unit/e2e suite and pnpm verify smoke using test/fake-claude/fake-claude.ts. |
| macOS CI test suite | `macos` | `fake` | `fake` | `.github/workflows/macos.yml` | Full pnpm test:ci on macos-15 with offline driver protocol tests and no real vendor CLIs (runs on nightly and release tags). |
| Windows integration and real-CLI mock-LLM | `windows` | `real` | `mock_llm` | `.github/workflows/windows.yml` | Real codex, pi, claude, and deepseek CLIs via fusa-supervisor and fusa-run.exe against loopback mock LLM, plus fusa-supervisor/fusa-win-helper Rust tests, core unit tests, and Windows ACL/sandbox integration tests. |
| Nightly Ubuntu real-CLI mock-LLM | `linux` | `real` | `mock_llm` | `.github/workflows/nightly.yml` | Scheduled nightly Ubuntu run with real claude, codex, pi, and deepseek CLIs in Linux bwrap against loopback mock LLM, plus Codex schema drift check. |
| Resident live-service bench | `multi` | `real` | `live_service` | `pnpm tester` | Real Feishu, real relay, and real vendor turns on owner Mac (claude, agy, codex) and Tokyo Linux host (claude); ingested on demand. |

## Recorded runs for this commit

| Run ID | Source | Platform | Kind | Commit | Completed | Evidence |
| --- | --- | --- | --- | --- | --- | --- |
| `gh-run:48241240093` | `check.yml` | Linux | `fake_cli_offline` | `5acaf1be` | 2026-12-09 | `https://github.com/ZN01NOTOK/Bellwood/actions/runs/48241240093` |
| `gh-run:48241240069` | `mac-desktop.yml` | macOS | `fake_cli_offline` | `5acaf1be` | 2026-12-09 | `https://github.com/ZN01NOTOK/Bellwood/actions/runs/48241240069` |
| `gh-run:48241240133:mock-llm` | `windows.yml` | Windows | `real_cli_mock_llm` | `5acaf1be` | 2026-12-09 | `https://github.com/ZN01NOTOK/Bellwood/actions/runs/48241240133` |
| `gh-run:48241240133:core` | `windows.yml` | Windows | `fake_cli_offline` | `5acaf1be` | 2026-12-09 | `https://github.com/ZN01NOTOK/Bellwood/actions/runs/48241240133` |

## Vendor x platform matrix

| Vendor | macOS | Windows | Linux |
| --- | --- | --- | --- |
| **Claude Code** (`claude`) | `unverified` | `real_cli_mock_llm` (windows.yml, CLI @anthropic-ai/claude-code@latest) | `fake_cli_offline` |
| **Antigravity** (`agy`) | `unverified` | `fake_cli_offline` | `fake_cli_offline` |
| **Codex** (`codex`) | `unverified` | `real_cli_mock_llm` (windows.yml, CLI 0.169.0) | `fake_cli_offline` |
| **Pi** (`pi`) | `unverified` | `real_cli_mock_llm` (windows.yml, CLI 1.5.2) | `fake_cli_offline` |
| **DeepSeek** (`deepseek`) | `unverified` | `real_cli_mock_llm` (windows.yml, CLI 0.2.2-rc.1) | `fake_cli_offline` |
| **Cursor** (`cursor`) | `unverified` | `unverified` | `fake_cli_offline` |
| **OpenCode** (`opencode`) | `unverified` | `unverified` | `fake_cli_offline` |
| **Kimi Code** (`kimi`) | `unverified` | `unverified` | `fake_cli_offline` |

## Detailed coverage and gaps

| Vendor | Platform | Tier | CLI / Model / Workflow | Evidence | Coverage notes and fallback tests |
| --- | --- | --- | --- | --- | --- |
| `claude` | macOS | `unverified` | - | - | mac-desktop.yml run 48241240069 verified arm64 DMG packaging, supervisor, write-scope sandbox tests, and --self-test on commit 5acaf1be, but no macos.yml full driver suite or resident Mac pnpm tester run is recorded for commit 5acaf1be yet. Fallback: `src/vendors/claude/protocol.test.ts`, `src/vendors/contract.test.ts`. |
| `claude` | Windows | `real_cli_mock_llm` | CLI @anthropic-ai/claude-code@latest via `windows.yml` | `https://github.com/ZN01NOTOK/Bellwood/actions/runs/48241240133` | Windows CI run 48241240133 on commit 5acaf1be ran real Claude Code CLI inside fusa-run.exe against loopback mock LLM only; no resident Windows live-account bench exists. Fallback: `test/mock-llm/real-cli-e2e.test.ts`, `test/mock-llm/real-cli-worktree.test.ts`, `src/vendors/claude/settings.test.ts`, `src/shared/vendor-guard.test.ts`. |
| `claude` | Linux | `fake_cli_offline` | - | `https://github.com/ZN01NOTOK/Bellwood/actions/runs/48241240093` | Covered by offline claude driver and contract tests in check.yml run 48241240093 on commit 5acaf1be; no nightly.yml real-CLI mock-LLM or live-service Linux turn was recorded for commit 5acaf1be yet. Fallback: `src/vendors/claude/protocol.test.ts`, `src/vendors/contract.test.ts`. |
| `agy` | macOS | `unverified` | - | - | mac-desktop.yml run 48241240069 verified arm64 DMG packaging, supervisor, write-scope sandbox tests, and --self-test on commit 5acaf1be, but no macos.yml full driver suite or resident Mac pnpm tester run is recorded for commit 5acaf1be yet. Fallback: `src/vendors/agy/driver.test.ts`, `src/vendors/contract.test.ts`. |
| `agy` | Windows | `fake_cli_offline` | - | `https://github.com/ZN01NOTOK/Bellwood/actions/runs/48241240133` | Covered by Windows hook and per-session gemini-dir tests in windows.yml run 48241240133 on commit 5acaf1be; real Antigravity CLI is not installed in Windows CI and no resident Windows live-account bench exists. Fallback: `test/windows/agy-hooks.test.ts`, `src/vendors/agy/gemini-dir.test.ts`, `src/shared/vendor-guard.test.ts`. |
| `agy` | Linux | `fake_cli_offline` | - | `https://github.com/ZN01NOTOK/Bellwood/actions/runs/48241240093` | Covered by offline ACP driver and contract tests in check.yml run 48241240093 on commit 5acaf1be; not installed in nightly.yml and marked accepted_gap on the Tokyo Linux bench. Fallback: `src/vendors/agy/driver.test.ts`, `src/vendors/contract.test.ts`. |
| `codex` | macOS | `unverified` | - | - | mac-desktop.yml run 48241240069 verified arm64 DMG packaging, supervisor, write-scope sandbox tests, and --self-test on commit 5acaf1be, but no macos.yml full driver suite or resident Mac pnpm tester run is recorded for commit 5acaf1be yet. Fallback: `src/vendors/codex/driver.test.ts`, `src/vendors/contract.test.ts`. |
| `codex` | Windows | `real_cli_mock_llm` | CLI 0.169.0 via `windows.yml` | `https://github.com/ZN01NOTOK/Bellwood/actions/runs/48241240133` | Windows CI run 48241240133 on commit 5acaf1be ran real Codex CLI inside fusa-run.exe against loopback mock LLM only; no resident Windows live-account bench exists. Fallback: `test/mock-llm/real-cli-e2e.test.ts`, `test/mock-llm/real-cli-worktree.test.ts`, `src/shared/vendor-guard.test.ts`. |
| `codex` | Linux | `fake_cli_offline` | - | `https://github.com/ZN01NOTOK/Bellwood/actions/runs/48241240093` | Covered by offline codex driver and contract tests in check.yml run 48241240093 on commit 5acaf1be; no nightly.yml real-CLI mock-LLM or live-service Linux turn was recorded for commit 5acaf1be yet. Fallback: `src/vendors/codex/driver.test.ts`, `src/vendors/contract.test.ts`. |
| `pi` | macOS | `unverified` | - | - | mac-desktop.yml run 48241240069 verified arm64 DMG packaging, supervisor, write-scope sandbox tests, and --self-test on commit 5acaf1be, but no macos.yml full driver suite or resident Mac pnpm tester run is recorded for commit 5acaf1be yet. Fallback: `src/vendors/pi/driver.test.ts`, `src/vendors/contract.test.ts`. |
| `pi` | Windows | `real_cli_mock_llm` | CLI 1.5.2 via `windows.yml` | `https://github.com/ZN01NOTOK/Bellwood/actions/runs/48241240133` | Windows CI run 48241240133 on commit 5acaf1be ran real Pi CLI inside fusa-run.exe against loopback mock LLM only; no resident Windows live-account bench exists. Fallback: `test/mock-llm/real-cli-e2e.test.ts`, `test/mock-llm/real-cli-worktree.test.ts`, `src/shared/vendor-guard.test.ts`. |
| `pi` | Linux | `fake_cli_offline` | - | `https://github.com/ZN01NOTOK/Bellwood/actions/runs/48241240093` | Covered by offline pi driver and contract tests in check.yml run 48241240093 on commit 5acaf1be; no nightly.yml real-CLI mock-LLM or live-service Linux turn was recorded for commit 5acaf1be yet. Fallback: `src/vendors/pi/driver.test.ts`, `src/vendors/contract.test.ts`. |
| `deepseek` | macOS | `unverified` | - | - | mac-desktop.yml run 48241240069 verified arm64 DMG packaging, supervisor, write-scope sandbox tests, and --self-test on commit 5acaf1be, but no macos.yml full driver suite or resident Mac pnpm tester run is recorded for commit 5acaf1be yet. Fallback: `src/vendors/deepseek/deepseek.test.ts`, `src/vendors/contract.test.ts`. |
| `deepseek` | Windows | `real_cli_mock_llm` | CLI 0.2.2-rc.1 via `windows.yml` | `https://github.com/ZN01NOTOK/Bellwood/actions/runs/48241240133` | Windows CI run 48241240133 on commit 5acaf1be ran real DeepSeek Harness CLI inside fusa-run.exe against loopback mock LLM only; no resident Windows live-account bench exists. Fallback: `test/mock-llm/real-cli-e2e.test.ts`, `test/mock-llm/real-cli-worktree.test.ts`, `src/shared/vendor-guard.test.ts`. |
| `deepseek` | Linux | `fake_cli_offline` | - | `https://github.com/ZN01NOTOK/Bellwood/actions/runs/48241240093` | Covered by offline deepseek driver and contract tests in check.yml run 48241240093 on commit 5acaf1be; no nightly.yml real-CLI mock-LLM or live-service Linux turn was recorded for commit 5acaf1be yet. Fallback: `src/vendors/deepseek/deepseek.test.ts`, `src/vendors/contract.test.ts`. |
| `cursor` | macOS | `unverified` | - | - | mac-desktop.yml run 48241240069 verified arm64 DMG packaging, supervisor, write-scope sandbox tests, and --self-test on commit 5acaf1be, but no macos.yml full driver suite is recorded for commit 5acaf1be yet and cursor is accepted_gap on the resident bench. Fallback: `src/vendors/cursor/cursor.test.ts`, `src/vendors/contract.test.ts`. |
| `cursor` | Windows | `unverified` | - | - | Neither real cursor-agent CLI nor cursor-specific driver tests ran in windows.yml run 48241240133 on commit 5acaf1be; cursor-agent is unsupported_protocol for mock-LLM and no Windows live bench exists. Fallback: `src/shared/vendor-guard.test.ts`. |
| `cursor` | Linux | `fake_cli_offline` | - | `https://github.com/ZN01NOTOK/Bellwood/actions/runs/48241240093` | Covered by offline driver and contract tests in check.yml run 48241240093 on commit 5acaf1be; cursor-agent uses proprietary Protobuf/ConnectRPC (unsupported_protocol in mock-LLM) and is accepted_gap on the resident bench. Fallback: `src/vendors/cursor/cursor.test.ts`, `src/vendors/contract.test.ts`. |
| `opencode` | macOS | `unverified` | - | - | mac-desktop.yml run 48241240069 verified arm64 DMG packaging, supervisor, write-scope sandbox tests, and --self-test on commit 5acaf1be, but no macos.yml full driver suite is recorded for commit 5acaf1be yet and opencode is accepted_gap on the resident bench. Fallback: `src/vendors/opencode/opencode.test.ts`, `src/vendors/contract.test.ts`. |
| `opencode` | Windows | `unverified` | - | - | Neither real OpenCode CLI nor opencode-specific driver tests ran in windows.yml run 48241240133 on commit 5acaf1be, and no resident Windows live-account bench exists. Fallback: `src/shared/vendor-guard.test.ts`. |
| `opencode` | Linux | `fake_cli_offline` | - | `https://github.com/ZN01NOTOK/Bellwood/actions/runs/48241240093` | Covered by offline driver and contract tests in check.yml run 48241240093 on commit 5acaf1be; not installed in nightly.yml and marked accepted_gap on the resident bench (no test account). Fallback: `src/vendors/opencode/opencode.test.ts`, `src/vendors/contract.test.ts`. |
| `kimi` | macOS | `unverified` | - | - | mac-desktop.yml run 48241240069 verified arm64 DMG packaging, supervisor, write-scope sandbox tests, and --self-test on commit 5acaf1be, but no macos.yml full driver suite is recorded for commit 5acaf1be yet and kimi is accepted_gap on the resident bench. Fallback: `src/vendors/kimi/kimi.test.ts`, `src/vendors/contract.test.ts`. |
| `kimi` | Windows | `unverified` | - | - | Neither real Kimi Code CLI nor kimi-specific driver tests ran in windows.yml run 48241240133 on commit 5acaf1be, and no resident Windows live-account bench exists. Fallback: `src/shared/vendor-guard.test.ts`. |
| `kimi` | Linux | `fake_cli_offline` | - | `https://github.com/ZN01NOTOK/Bellwood/actions/runs/48241240093` | Covered by offline driver and contract tests in check.yml run 48241240093 on commit 5acaf1be; not installed in nightly.yml and marked accepted_gap on the resident bench (no test account). Fallback: `src/vendors/kimi/kimi.test.ts`, `src/vendors/contract.test.ts`. |

## Reproduce and update

Offline `check` validates schema, commit-bound run references, workflow configs, Markdown sync, and packaged Feishu commands without network access. Pass `--verify-runs` to also check the commit, workflow, runner platform, and successful completion of the required test steps against GitHub Actions metadata for each recorded CI run.

```sh
node scripts/verification-matrix.ts check
node scripts/verification-matrix.ts check --verify-runs
node scripts/verification-matrix.ts render --write
node scripts/verification-matrix.ts ingest-tester --run <run-record.json> --write
```
