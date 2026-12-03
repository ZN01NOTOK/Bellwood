# Verification matrix

> Snapshot: 2026-11-29 (commit `82195a9c`)

Commit-bound verification status for Bellwood **v0.5.0** across all 8 registered agent CLIs and 3 platforms. Generated from [`docs/verification-matrix.json`](verification-matrix.json); do not edit by hand.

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
| `gh-run:46269842831` | `check.yml` | Linux | `fake_cli_offline` | `82195a9c` | 2026-11-29 | `https://github.com/maodesikeng-boop/agent-hub/actions/runs/46269842831` |
| `gh-run:46269959774` | `macos.yml` | macOS | `fake_cli_offline` | `82195a9c` | 2026-11-29 | `https://github.com/maodesikeng-boop/agent-hub/actions/runs/46269959774` |
| `gh-run:46269966768:mock-llm` | `windows.yml` | Windows | `real_cli_mock_llm` | `82195a9c` | 2026-11-29 | `https://github.com/maodesikeng-boop/agent-hub/actions/runs/46269966768` |
| `gh-run:46269966768:core` | `windows.yml` | Windows | `fake_cli_offline` | `82195a9c` | 2026-11-29 | `https://github.com/maodesikeng-boop/agent-hub/actions/runs/46269966768` |
| `gh-run:46269982123:mock-llm` | `nightly.yml` | Linux | `real_cli_mock_llm` | `82195a9c` | 2026-11-29 | `https://github.com/maodesikeng-boop/agent-hub/actions/runs/46269982123/job/141368493458` |

## Vendor x platform matrix

| Vendor | macOS | Windows | Linux |
| --- | --- | --- | --- |
| **Claude Code** (`claude`) | `fake_cli_offline` | `fake_cli_offline` | `real_cli_mock_llm` (nightly.yml, CLI 2.1.332) |
| **Antigravity** (`agy`) | `fake_cli_offline` | `unverified` | `fake_cli_offline` |
| **Codex** (`codex`) | `fake_cli_offline` | `real_cli_mock_llm` (windows.yml, CLI 0.169.0) | `real_cli_mock_llm` (nightly.yml, CLI 0.172.0) |
| **Pi** (`pi`) | `fake_cli_offline` | `real_cli_mock_llm` (windows.yml, CLI 1.5.2) | `real_cli_mock_llm` (nightly.yml, CLI 1.7.0) |
| **DeepSeek** (`deepseek`) | `fake_cli_offline` | `unverified` | `real_cli_mock_llm` (nightly.yml, CLI 0.2.2-rc.1) |
| **Cursor** (`cursor`) | `fake_cli_offline` | `unverified` | `fake_cli_offline` |
| **OpenCode** (`opencode`) | `fake_cli_offline` | `unverified` | `fake_cli_offline` |
| **Kimi Code** (`kimi`) | `fake_cli_offline` | `unverified` | `fake_cli_offline` |

## Detailed coverage and gaps

| Vendor | Platform | Tier | CLI / Model / Workflow | Evidence | Coverage notes and fallback tests |
| --- | --- | --- | --- | --- | --- |
| `claude` | macOS | `fake_cli_offline` | - | `https://github.com/maodesikeng-boop/agent-hub/actions/runs/46269959774` | The macOS suite exercised offline claude driver and contract tests. No real claude CLI turn on macOS was recorded for commit 82195a9c. Fallback: `src/vendors/claude/protocol.test.ts`, `src/vendors/contract.test.ts`. |
| `claude` | Windows | `fake_cli_offline` | - | `https://github.com/maodesikeng-boop/agent-hub/actions/runs/46269966768` | Covered by Windows settings and guard unit tests in windows.yml run 46269966768 on commit 82195a9c; no real Claude CLI turn runs in Windows CI or on a resident Windows bench. Fallback: `src/vendors/claude/settings.test.ts`, `src/shared/vendor-guard.test.ts`. |
| `claude` | Linux | `real_cli_mock_llm` | CLI 2.1.332 via `nightly.yml` | `https://github.com/maodesikeng-boop/agent-hub/actions/runs/46269982123/job/141368493458` | The real claude CLI ran inside bwrap against the loopback mock LLM. No live-service Linux turn was recorded for commit 82195a9c. Fallback: `test/mock-llm/real-cli-e2e.test.ts`, `src/vendors/claude/protocol.test.ts`, `src/vendors/contract.test.ts`. |
| `agy` | macOS | `fake_cli_offline` | - | `https://github.com/maodesikeng-boop/agent-hub/actions/runs/46269959774` | The macOS suite exercised offline agy driver and contract tests. No real agy CLI turn on macOS was recorded for commit 82195a9c. Fallback: `src/vendors/agy/driver.test.ts`, `src/vendors/contract.test.ts`. |
| `agy` | Windows | `unverified` | - | - | Neither real Antigravity CLI nor agy-specific driver tests ran in windows.yml run 46269966768 on commit 82195a9c, and no resident Windows live-account bench exists. Fallback: `src/shared/vendor-guard.test.ts`. |
| `agy` | Linux | `fake_cli_offline` | - | `https://github.com/maodesikeng-boop/agent-hub/actions/runs/46269842831` | Covered by offline ACP driver and contract tests in check.yml run 46269842831 on commit 82195a9c; not installed in nightly.yml and marked accepted_gap on the Tokyo Linux bench. Fallback: `src/vendors/agy/driver.test.ts`, `src/vendors/contract.test.ts`. |
| `codex` | macOS | `fake_cli_offline` | - | `https://github.com/maodesikeng-boop/agent-hub/actions/runs/46269959774` | The macOS suite exercised offline codex driver and contract tests. No real codex CLI turn on macOS was recorded for commit 82195a9c. Fallback: `src/vendors/codex/driver.test.ts`, `src/vendors/contract.test.ts`. |
| `codex` | Windows | `real_cli_mock_llm` | CLI 0.169.0 via `windows.yml` | `https://github.com/maodesikeng-boop/agent-hub/actions/runs/46269966768` | Windows CI run 46269966768 on commit 82195a9c ran real Codex CLI inside fusa-run.exe against loopback mock LLM only; no resident Windows live-account bench exists. Fallback: `test/mock-llm/real-cli-e2e.test.ts`, `src/shared/vendor-guard.test.ts`. |
| `codex` | Linux | `real_cli_mock_llm` | CLI 0.172.0 via `nightly.yml` | `https://github.com/maodesikeng-boop/agent-hub/actions/runs/46269982123/job/141368493458` | The real codex CLI ran inside bwrap against the loopback mock LLM. No live-service Linux turn was recorded for commit 82195a9c. Fallback: `test/mock-llm/real-cli-e2e.test.ts`, `src/vendors/codex/driver.test.ts`, `src/vendors/contract.test.ts`. |
| `pi` | macOS | `fake_cli_offline` | - | `https://github.com/maodesikeng-boop/agent-hub/actions/runs/46269959774` | The macOS suite exercised offline pi driver and contract tests. No real pi CLI turn on macOS was recorded for commit 82195a9c. Fallback: `src/vendors/pi/driver.test.ts`, `src/vendors/contract.test.ts`. |
| `pi` | Windows | `real_cli_mock_llm` | CLI 1.5.2 via `windows.yml` | `https://github.com/maodesikeng-boop/agent-hub/actions/runs/46269966768` | Windows CI run 46269966768 on commit 82195a9c ran real Pi CLI inside fusa-run.exe against loopback mock LLM only; no resident Windows live-account bench exists. Fallback: `test/mock-llm/real-cli-e2e.test.ts`, `src/shared/vendor-guard.test.ts`. |
| `pi` | Linux | `real_cli_mock_llm` | CLI 1.7.0 via `nightly.yml` | `https://github.com/maodesikeng-boop/agent-hub/actions/runs/46269982123/job/141368493458` | The real pi CLI ran inside bwrap against the loopback mock LLM. No live-service Linux turn was recorded for commit 82195a9c. Fallback: `test/mock-llm/real-cli-e2e.test.ts`, `src/vendors/pi/driver.test.ts`, `src/vendors/contract.test.ts`. |
| `deepseek` | macOS | `fake_cli_offline` | - | `https://github.com/maodesikeng-boop/agent-hub/actions/runs/46269959774` | The macOS suite exercised offline deepseek driver and contract tests. No real deepseek CLI turn on macOS was recorded for commit 82195a9c. Fallback: `src/vendors/deepseek/deepseek.test.ts`, `src/vendors/contract.test.ts`. |
| `deepseek` | Windows | `unverified` | - | - | Neither real DeepSeek Harness CLI nor deepseek-specific driver tests ran in windows.yml run 46269966768 on commit 82195a9c, and no resident Windows live-account bench exists. Fallback: `src/shared/vendor-guard.test.ts`. |
| `deepseek` | Linux | `real_cli_mock_llm` | CLI 0.2.2-rc.1 via `nightly.yml` | `https://github.com/maodesikeng-boop/agent-hub/actions/runs/46269982123/job/141368493458` | The real deepseek CLI ran inside bwrap against the loopback mock LLM. No live-service Linux turn was recorded for commit 82195a9c. Fallback: `test/mock-llm/real-cli-e2e.test.ts`, `src/vendors/deepseek/deepseek.test.ts`, `src/vendors/contract.test.ts`. |
| `cursor` | macOS | `fake_cli_offline` | - | `https://github.com/maodesikeng-boop/agent-hub/actions/runs/46269959774` | The macOS suite exercised offline cursor driver and contract tests. No real cursor CLI turn on macOS was recorded for commit 82195a9c. Fallback: `src/vendors/cursor/cursor.test.ts`, `src/vendors/contract.test.ts`. |
| `cursor` | Windows | `unverified` | - | - | Neither real cursor-agent CLI nor cursor-specific driver tests ran in windows.yml run 46269966768 on commit 82195a9c; cursor-agent is unsupported_protocol for mock-LLM and no Windows live bench exists. Fallback: `src/shared/vendor-guard.test.ts`. |
| `cursor` | Linux | `fake_cli_offline` | - | `https://github.com/maodesikeng-boop/agent-hub/actions/runs/46269842831` | Covered by offline driver and contract tests in check.yml run 46269842831 on commit 82195a9c; cursor-agent uses proprietary Protobuf/ConnectRPC (unsupported_protocol in mock-LLM) and is accepted_gap on the resident bench. Fallback: `src/vendors/cursor/cursor.test.ts`, `src/vendors/contract.test.ts`. |
| `opencode` | macOS | `fake_cli_offline` | - | `https://github.com/maodesikeng-boop/agent-hub/actions/runs/46269959774` | The macOS suite exercised offline opencode driver and contract tests. No real opencode CLI turn on macOS was recorded for commit 82195a9c. Fallback: `src/vendors/opencode/opencode.test.ts`, `src/vendors/contract.test.ts`. |
| `opencode` | Windows | `unverified` | - | - | Neither real OpenCode CLI nor opencode-specific driver tests ran in windows.yml run 46269966768 on commit 82195a9c, and no resident Windows live-account bench exists. Fallback: `src/shared/vendor-guard.test.ts`. |
| `opencode` | Linux | `fake_cli_offline` | - | `https://github.com/maodesikeng-boop/agent-hub/actions/runs/46269842831` | Covered by offline driver and contract tests in check.yml run 46269842831 on commit 82195a9c; not installed in nightly.yml and marked accepted_gap on the resident bench (no test account). Fallback: `src/vendors/opencode/opencode.test.ts`, `src/vendors/contract.test.ts`. |
| `kimi` | macOS | `fake_cli_offline` | - | `https://github.com/maodesikeng-boop/agent-hub/actions/runs/46269959774` | The macOS suite exercised offline kimi driver and contract tests. No real kimi CLI turn on macOS was recorded for commit 82195a9c. Fallback: `src/vendors/kimi/kimi.test.ts`, `src/vendors/contract.test.ts`. |
| `kimi` | Windows | `unverified` | - | - | Neither real Kimi Code CLI nor kimi-specific driver tests ran in windows.yml run 46269966768 on commit 82195a9c, and no resident Windows live-account bench exists. Fallback: `src/shared/vendor-guard.test.ts`. |
| `kimi` | Linux | `fake_cli_offline` | - | `https://github.com/maodesikeng-boop/agent-hub/actions/runs/46269842831` | Covered by offline driver and contract tests in check.yml run 46269842831 on commit 82195a9c; not installed in nightly.yml and marked accepted_gap on the resident bench (no test account). Fallback: `src/vendors/kimi/kimi.test.ts`, `src/vendors/contract.test.ts`. |

## Reproduce and update

Offline `check` validates schema, commit-bound run references, workflow configs, Markdown sync, and packaged Feishu commands without network access. Pass `--verify-runs` to also check the commit, workflow, runner platform, and successful completion of the required test steps against GitHub Actions metadata for each recorded CI run.

```sh
node scripts/verification-matrix.ts check
node scripts/verification-matrix.ts check --verify-runs
node scripts/verification-matrix.ts render --write
node scripts/verification-matrix.ts ingest-tester --run <run-record.json> --write
```
