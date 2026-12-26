<div align="center">

<img src="docs/screenshots/icon-256.png" width="112" alt="Bellwood">

# Bellwood

### One conversation. A multi-agent workflow you can trust.

One continuous conversation per project, orchestrating coding agents from any vendor inside isolated workspaces, with one entry point across your computers and direct Feishu support without a server.

**[Project Manager](#one-conversation-for-the-whole-project)** &nbsp;&nbsp;&nbsp; **[Router & Feishu](#one-entry-point-across-devices-and-feishu)** &nbsp;&nbsp;&nbsp; **[Quick start](#quick-start)** &nbsp;&nbsp;&nbsp; **[Security & Terms](#security-and-terms)** &nbsp;&nbsp;&nbsp; **English**, [简体中文](README.zh-CN.md)

<br>

<img src="docs/screenshots/readme/workspace-en.png" width="900" alt="Bellwood workbench with Router and projects grouped by computer on the left, one Project Manager conversation with a live progress checklist and decision card in the center, and the Work panel (Active, Completed, Info) running multiple parallel Task Graphs on the right">

</div>

<br>

If one agent in one terminal on one repository already covers your day, you do not need Bellwood. If you run parallel work across multiple tools and want them to stay dependable without babysitting terminals, Bellwood is built for that.

## One conversation for the whole project

You talk to one local **Project Manager (PM)** instead of juggling terminal tabs, tracking stalled windows, or re-explaining project rules every time you switch tools.

- **Remembers your project, even across long threads and vendor switches.** Project conventions and lessons live in plain Markdown files you can inspect or edit anytime from the Project Manager's profile (click its name above the chat). When a thread grows long, Bellwood prepares a clean handover in the background and rotates to a fresh session between turns. When a quota runs out, switch to another vendor in one click and keep going with your context and active work intact.
- **Runs multiple workflows in parallel and only interrupts when you are needed.** Complex requests split into parallel Task Graphs tracked in the Work panel, one list of what **Needs you**, what is **In progress**, and **Recent** deliveries, alongside a live in-chat progress checklist. Each code-writing task runs in its own isolated git worktree so parallel work never collides. Completed steps hand off automatically; Bellwood only raises a decision card with a recommended choice when work hits a fork, drifts, or fails.
- **Tames eight different CLIs under one dependable layer.** Supports **Claude Code** (`claude`), **Antigravity** (`agy`), **Codex** (`codex`), **Pi** (`pi`), **DeepSeek Harness** (`dsh`), **Cursor** (`cursor-agent`), **OpenCode** (`opencode`), and **Kimi Code** (`kimi`), all running locally under your own subscription or API key. Every CLI behaves differently underneath: different protocols, quota errors, stop signals, and recovery quirks. Bellwood absorbs those differences in one local daemon. Each step records its outcome to the local ledger before advancing so restarts and drops recover cleanly; pressing **Stop** cleans up the full process tree with no leftover background tasks; native OS sandboxes keep every code-writing task inside its workspace and away from your tokens and private files, while read-only tasks read what the Project Manager reads but cannot write anywhere. Manage project tools and clean up leftover worktrees or processes anytime under **Settings → Capabilities** and **Settings → Resources**.

<div align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/readme/pm-workers-dark.svg">
  <img src="docs/screenshots/readme/pm-workers.svg" width="900" alt="Project Manager to Worker architecture: PM calls hub.sock into SQLite WAL ledger and DAG scheduler, dispatching through unified multi-vendor drivers and fault recovery to parallel Workers inside isolated git worktrees and native OS sandboxes">
</picture>
</div>

## One entry point across devices and Feishu

When your repositories span a laptop, a desktop, and a Linux server, **Router** gives you a single inbox in the sidebar for every pending decision and delivery. Mention a project by name to check status or start work without remembering hostnames or folder paths.

- **Connects your computers without touching your code.** Pairing devices is straightforward. Once connected, computers on the same LAN talk directly; across networks, traffic passes through an end-to-end encrypted relay that cannot read the contents. Your code, chat history, and keys stay on your own machines, with no public port or SSH tunnel required.
- **Direct Feishu integration with no server to host.** Open **Settings → Channels** to scan a QR code and pair your bot. Bellwood connects outward from your computer, so you need no domain, public IP, or cloud box. All of your computers share one bot: when your laptop goes to sleep, another online computer automatically takes over and catches up on missed messages after brief disconnects. Message the bot directly for Router, or work inside each project's dedicated group, where teammates start in read-only observer mode by default and `@`-mentioning the bot launches local work and posts screenshots and decision cards right back to the chat.

<div align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/readme/architecture-dark.svg">
  <img src="docs/screenshots/readme/architecture.svg" width="900" alt="Bellwood system architecture: Desktop and Web UI, mTLS multi-device mesh, and outbound Feishu WebSocket connecting through the local daemon to eight local coding agent CLIs">
</picture>
</div>

<br>

<div align="center">
<img src="docs/screenshots/readme/router-en.png" width="900" alt="Router workbench aggregating pending decision cards and cross-device replies across paired computers">
</div>

<br>

<div align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/readme/feishu-group-dark.svg">
  <img src="docs/screenshots/readme/feishu-group.svg" width="900" alt="Feishu team workflow: background discussion buffering, @Bellwood triggering local isolated work and browser verification, and cards posting screenshots and decision buttons back to the group">
</picture>
</div>

## Quick start

### 1. Download the desktop app (unsigned preview)

Download from **[GitHub Releases](https://github.com/ZN01NOTOK/Bellwood/releases/latest)**:

| Platform | Installer | Checksum |
| :-- | :-- | :-- |
| **macOS 13+** (Apple silicon, bundles runtime and daemon) | [`Bellwood-macos-arm64.dmg`](https://github.com/ZN01NOTOK/Bellwood/releases/latest/download/Bellwood-macos-arm64.dmg) | [`.sha256`](https://github.com/ZN01NOTOK/Bellwood/releases/latest/download/Bellwood-macos-arm64.dmg.sha256) |
| **Windows x64** (Windows 11 recommended; no admin rights, no WSL 2, bundles runtime) | [`Bellwood-windows-x64-setup.exe`](https://github.com/ZN01NOTOK/Bellwood/releases/latest/download/Bellwood-windows-x64-setup.exe) | [`.sha256`](https://github.com/ZN01NOTOK/Bellwood/releases/latest/download/Bellwood-windows-x64-setup.exe.sha256) |

Both builds are unsigned previews, so first launch needs OS approval. On **macOS**, drag **Bellwood** to **Applications**, open it once and click **Done**, then choose **Open Anyway** in **System Settings → Privacy & Security**. On **Windows**, click **More info → Run anyway** on SmartScreen (for parallel git worktrees on Windows, install Git for Windows in **Settings → Providers** or run `winget install --id Git.Git -e --source winget`).

<details>
<summary><b>Verify checksums and GitHub build provenance</b></summary>

<br>

```sh
# macOS
shasum -a 256 -c Bellwood-macos-arm64.dmg.sha256
gh attestation verify Bellwood-macos-arm64.dmg -R ZN01NOTOK/Bellwood
```

```powershell
# Windows
Get-FileHash Bellwood-windows-x64-setup.exe -Algorithm SHA256
gh attestation verify Bellwood-windows-x64-setup.exe -R ZN01NOTOK/Bellwood
```

</details>

### 2. Connect an agent CLI

Launch **Bellwood** and open **Settings → Providers** (it opens automatically if no CLI is ready yet). Click **Install** and **Sign in...** beside any supported CLI to use your existing account or API key. When no vendor is specified, Bellwood picks the first usable CLI on that computer automatically.

<details>
<summary><b>Install agent CLIs manually from a terminal</b></summary>

<br>

- **Claude Code (`claude`).** On macOS and Linux, run `curl -fsSL https://claude.ai/install.sh | bash`. On Windows PowerShell, run `irm https://claude.ai/install.ps1 | iex`. Sign in with `claude auth login`.
- **Antigravity (`agy`).** On macOS and Linux, run `curl -fsSL https://antigravity.google/cli/install.sh | bash`. On Windows PowerShell, run `irm https://antigravity.google/cli/install.ps1 | iex`. Run `agy` to sign in, or enter your Gemini API key under **Settings → Providers → Antigravity → API key** (Bellwood stores `GEMINI_API_KEY` for the daemon and sets `"modelProvider": "gemini"` in `~/.gemini/antigravity-cli/settings.json` automatically; note that multiple Bellwood instances under the same OS user share that config file). If configuring manually instead, set `"modelProvider": "gemini"` in `~/.gemini/antigravity-cli/settings.json` and pass `GEMINI_API_KEY` into the Bellwood daemon's environment (exporting it in a terminal after Bellwood has already started will not reach the daemon; on Linux `systemd --user`, set it with `Environment=` or `EnvironmentFile=` in the unit file).
- **Codex (`codex`).** On macOS and Linux, run `curl -fsSL https://chatgpt.com/codex/install.sh | sh`. On Windows, run `npm install -g @openai/codex`. Sign in with `codex login`, or `codex login --device-auth` on headless servers.
- **Pi (`pi`).** On macOS and Linux, run `curl -fsSL https://pi.dev/install.sh | sh`. On Windows PowerShell, run `irm https://pi.dev/install.ps1 | iex` (or `npm install -g --ignore-scripts @earendil-works/pi-coding-agent`). Run `pi` and type `/login`.
- **DeepSeek Harness (`dsh`).** Run `npm install -g @deepseek-ai/dsh@0.2.2-rc.1`, then run `dsh` or write `DEEPSEEK_API_KEY=<key>` to `~/.dsh/.env`.
- **Cursor (`cursor-agent`).** On macOS and Linux, run `curl https://cursor.com/install -fsS | bash`. On Windows PowerShell, run `irm 'https://cursor.com/install?win32=true' | iex`. Sign in with `cursor-agent login`.
- **OpenCode (`opencode`).** On macOS and Linux, run `curl -fsSL https://opencode.ai/v2/install | bash`. On Windows, run `npm install -g @opencode/cli`. Sign in with `opencode auth login`, or paste an OpenCode Zen key (`OPENCODE_API_KEY`) in **Settings → Providers**.
- **Kimi Code (`kimi`).** On macOS and Linux, run `curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash`. On Windows PowerShell, run `irm https://code.kimi.com/kimi-code/install.ps1 | iex` (or `npm install -g @moonshot-ai/kimi-code` with Node.js 22.19+). Sign in with `kimi login`, or paste a Kimi Platform API key in **Settings → Providers**.

</details>

### 3. Create your first project manager and send a task

Click `+` beside the target computer in the sidebar to open **New project manager**, enter a **Name**, pick your repository in **Main folder** (or type an absolute path on Linux), and click **Create** to send your first task.

<details>
<summary><b>Connect Feishu, Linux, or other computers (optional)</b></summary>

<br>

- **Feishu bot and project groups.** Open **Settings → Channels** in the desktop or web app, click **Show QR code** to scan with Feishu and create your bot, then send the 6-digit binding code to the bot in a direct message to bind the owner and sync project groups. The same page also supports manual App ID / App Secret setup, per-group trigger and guest access policies, resync, and disconnect (with several paired computers, the same page lists each computer's groups and the **Hub order** that decides which computer hosts the bot). For terminal or headless setups, the bundled CLI remains available while the app or daemon is running (use `status` to inspect bindings):
  - **macOS (`Bellwood.app`):**
    ```sh
    /Applications/Bellwood.app/Contents/Resources/runtime/node/bin/node /Applications/Bellwood.app/Contents/Resources/runtime/daemon/src/feishu/main.ts connect
    /Applications/Bellwood.app/Contents/Resources/runtime/node/bin/node /Applications/Bellwood.app/Contents/Resources/runtime/daemon/src/feishu/main.ts status
    ```
  - **Windows (`Bellwood-windows-x64-setup.exe`, PowerShell):**
    ```powershell
    & "$env:LOCALAPPDATA\Bellwood\node\node.exe" "$env:LOCALAPPDATA\Bellwood\daemon\src\feishu\main.ts" connect
    & "$env:LOCALAPPDATA\Bellwood\node\node.exe" "$env:LOCALAPPDATA\Bellwood\daemon\src\feishu\main.ts" status
    ```
  - **Linux or source checkout:** from the repository root, run `node src/feishu/main.ts connect` to scan and connect, or `node src/feishu/main.ts status` to inspect bindings.
- **Multiple computers.** Bellwood includes an official public blind relay and GitHub Device Flow client ID. Open **Settings → Computers**, sign in with the same GitHub account on each computer, and compare the six-digit code on both screens to trust the device. Override with `FUSA_RELAY_URL` and `FUSA_GITHUB_CLIENT_ID` for a self-hosted relay.
- **Always-on Linux daemon.** Run Bellwood as a `systemd --user` service and run `sudo scripts/linux-sandbox-setup.sh` once to enable `bubblewrap`. See the [Linux setup guide](docs/linux.md).

</details>

<details>
<summary><b>Build from source, environment variables, and built-in hub CLI</b></summary>

<br>

Requires **Node.js >= 24.12** (native `.ts` execution and `node:sqlite`), **pnpm 10**, and **git**. Internal package names, `~/.agent-hub`, and `fusa-*` crates keep their historical names for zero-migration upgrades; see [docs/README.md](docs/README.md#naming-lineage).

```sh
git clone https://github.com/ZN01NOTOK/Bellwood.git
cd agent-hub
pnpm install --frozen-lockfile
pnpm start                          # builds dist/web and starts daemon on 127.0.0.1:4317
```

- **Build macOS app:** `pnpm build && bash scripts/build-mac-app.sh --install` (pass `--dist` for a standalone bundle; see [docs/releasing.md](docs/releasing.md#macos-packaging)).
- **Build Windows NSIS installer** (requires Rust `x86_64-pc-windows-msvc` and VS C++ Build Tools):
  ```powershell
  pnpm install --frozen-lockfile
  pnpm build
  cargo build --release --manifest-path apps/windows/Cargo.toml --workspace --bins --locked
  node scripts/stage-win-runtime.ts --out-dir apps/windows/crates/fusa-desktop/staged-runtime --helpers-dir apps/windows/target/release --target-os win32
  cd apps/windows/crates/fusa-desktop
  ..\..\..\..\node_modules\.bin\tauri build --bundles nsis --config tauri.bundle.conf.json -- --locked
  ```

**Environment variables (all optional)**

| Variable | Default | Description |
| :-- | :-- | :-- |
| `AGENT_HUB_HOME` | `~/.agent-hub` | Data directory for SQLite ledger, tokens, worktrees, uploads, logs, and PM memory. Keep under 103 bytes on macOS and Linux; Windows uses named pipes. |
| `AGENT_HUB_PORT` | `4317` | Loopback web UI port (`127.0.0.1` only). Set `0` for an OS-assigned port. |
| `FUSA_MESH_PORT` | `4320` | LAN mutual-TLS listen port for paired devices. Set `0` for an OS-assigned port. |
| `AGENT_HUB_CLAUDE`, `AGENT_HUB_AGY`, `AGENT_HUB_CODEX`, `AGENT_HUB_PI`, `AGENT_HUB_DEEPSEEK`, `AGENT_HUB_CURSOR`, `AGENT_HUB_OPENCODE`, `AGENT_HUB_KIMI` | `claude`, `agy`, `codex`, `pi`, `dsh`, `cursor-agent`, `opencode`, `kimi` | Override the executable name or path for each agent CLI (`~/` expansion supported). |
| `AGENT_HUB_DEFAULT_MODEL` | unset | Default model for the initial PM created on first launch. |
| `FUSA_RELAY_URL`, `FUSA_GITHUB_CLIENT_ID` | official defaults | Override with your own relay URL or GitHub OAuth App Client ID with Device Flow enabled. |
| `AGENT_HUB_REPO_DIR`, `AGENT_HUB_NODE` | `Info.plist` values | Source-built `Bellwood.app` only: override repository or Node executable path at runtime. |

**Built-in `hub` CLI** (called automatically by your Project Manager behind the scenes while you chat in plain language):

```sh
hub graph create --stdin                                   # declare a multi-step Task Graph with automatic handoff
hub worker start --title "..." --stdin                     # dispatch one Worker into an isolated git worktree
hub ask --option "A" --option "B" --recommended A --stdin  # post a decision card with a recommended choice
hub trigger add --name "..." --on "hub clock --daily 09:00" --stdin  # wake the PM on a schedule
hub trigger add --name "..." --on "..." --once --stdin     # wake the PM when an external command reports a result
hub trigger test --event report --status done              # preview historical matches without sending reminders
hub trigger add --name "Check progress" --event report --status done --stdin  # attach a reminder to completed reports
hub help trigger                                           # see event filters, delivery modes and script permissions
hub caps                                                   # list available capabilities on this project
```

</details>

## Security and terms

### Sandbox boundaries

- **Regular Workers.** Native OS sandboxes (`sandbox-exec` on macOS, `bubblewrap` on Linux, and `fusa-run.exe` on Windows) restrict each Worker to its own worktree inside protected roots, block reads of Bellwood's data directory (ledger, tokens, keys, and PM memory), and block access to the admin socket ([docs/write-scope.md](docs/write-scope.md)).
- **Read-only Workers.** Block writes outside a private temp directory and required runtime paths while reading what the Project Manager reads, including the data directory and local credentials ([docs/write-scope.md](docs/write-scope.md#read-only-worker-isolation)). On Windows 11 24H2 or later, all read-only Workers (including `codex` and `claude`) run inside Bellwood's outer `@microsoft/mxc-sdk` ProcessContainer when available. When MXC is unavailable, read-only vendor Workers fall back to `fusa-run.exe --sandbox worker --worker readonly` (locking the data directory and worktrees read-only in the kernel while still blocking data-directory reads), a disposable detached git worktree for Git repositories (unless `--no-worktree` is set, or for side chats), a `pre-push` hook, and vendor tool-level read-only guards, with an explicit `Worktree RO` or `Tool-level RO` status pill in the workbench. Shell-only read-only surfaces (`hub trigger --on`, event checks with `--check` and stdio MCP annotation probing) remain strictly MXC-only and fail closed, and all Workers fail closed if `fusa-run.exe` itself is unavailable.
- **User-confirmed Computer Use exceptions (macOS only).** A Worker that explicitly mounts a Computer Use capability can request `--no-outer-sandbox` to avoid nested sandbox conflicts, but it pauses until you approve the run in the Web workbench and requires separate per-app confirmation before controlling each desktop app. Both approvals expire automatically when that Worker ends.
- **Project Managers and local network.** Project Managers run as your OS user without an outer sandbox, and the local web UI listens on `127.0.0.1` only by default. See [SECURITY.md](SECURITY.md) for the full threat model and private vulnerability reporting.

### Vendor terms of service

Bellwood does not proxy or resell model APIs. It runs official CLIs locally under **your own account or API key**. Review each provider's terms before use; this project cannot grant permission on a vendor's behalf:

- **Google Antigravity (`agy`).** Section 6 of the [Google Antigravity Additional Terms](https://antigravity.google/terms/) prohibits accessing the service through third-party software, tools, or services and warns of account suspension or termination. Google has not clarified whether driving the official `agy` CLI locally in headless mode falls under this clause; treat it as a real risk and decide for yourself.
- **Other providers:** [Claude Code](https://code.claude.com/docs/en/legal-and-compliance), [Codex](https://openai.com/policies/row-terms-of-use/), [Pi (MIT)](https://pi.dev), [DeepSeek Harness (MIT)](https://cdn.deepseek.com/policies/en-US/deepseek-open-platform-terms-of-service.html), [Cursor](https://cursor.com/terms-of-service), [OpenCode (MIT)](https://opencode.ai), [Kimi Code](https://www.kimi.com/code/docs/en/).

### Contributing and license

See [CONTRIBUTING.md](CONTRIBUTING.md) for contribution rules, and [docs/README.md](docs/README.md) and [docs/dependencies.md](docs/dependencies.md) for guides, architecture docs, and dependency notes. Pixel fruit slimes and bell icons are rendered from [`src/shared/slimes.ts`](src/shared/slimes.ts). Licensed under [MIT](LICENSE).
