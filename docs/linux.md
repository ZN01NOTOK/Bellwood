# Running Bellwood on Linux

Guide for deploying the Bellwood daemon on Ubuntu 22.04 or 24.04+ as a non-root user.

## Key runtime rules

- **Loopback-only HTTP listener**: `src/daemon/ui-server/server.ts` binds strictly to `127.0.0.1` (`4317` by default) and validates `Host` and `Origin` headers against DNS rebinding. Never expose this port on `0.0.0.0` or a public firewall; reach a Linux server through [Account mesh](architecture.md#account-mesh-and-relay), [Feishu](architecture.md#feishu-integration), or `ssh -L`.
- **Headless capabilities**: `/api/state` reports server capabilities so the web UI hides desktop-only OS pickers (`Choose...` and `Show in Finder`); enter absolute folder paths directly and download files from the browser or Feishu.
- **Mandatory `bubblewrap` Worker sandbox**: Linux enforces Worker write and `dataDir` read boundaries with `bubblewrap` (`bwrap`). Run `sudo scripts/linux-sandbox-setup.sh` once during setup; if `osSandboxAvailable()` fails, the daemon refuses to start Workers rather than running unsandboxed ([Linux `bubblewrap` sandbox](write-scope.md#linux-bubblewrap-bwrap)).

## 1. Install Node.js, pnpm, and sandbox prerequisites

Bellwood requires **Node.js >= 24.12** (`node:sqlite` and native TypeScript execution), **pnpm 10**, `git`, and `procps` (`ps`):

```sh
sudo apt-get update && sudo apt-get install -y git procps
# Install Node.js 24 LTS from https://nodejs.org/en/download into /usr/local or ~/.local, then enable pnpm:
corepack enable pnpm

git clone https://github.com/ZN01NOTOK/Bellwood.git ~/agent-hub
cd ~/agent-hub
pnpm install --frozen-lockfile
pnpm build
sudo scripts/linux-sandbox-setup.sh
```

`sudo scripts/linux-sandbox-setup.sh` installs `bubblewrap` and `socat`, loads `/etc/apparmor.d/bwrap` so unprivileged user namespaces work under Ubuntu 24.04's AppArmor policy, and prints `bwrap-ok`.

## 2. Install and sign in to agent CLIs

You can install and authenticate any supported CLI from **Settings → Providers** in the web UI (including headless device-code and loopback callback paste flows), or run `scripts/provision-linux.sh` or manual commands as the daemon's OS user:

| Vendor | Install on Linux | Headless sign-in |
| --- | --- | --- |
| Claude Code (`claude`) | `curl -fsSL https://claude.ai/install.sh \| bash` | `claude auth login` |
| Codex (`codex`) | `curl -fsSL https://chatgpt.com/codex/install.sh \| sh` | `codex login --device-auth` |
| Antigravity (`agy`) | `curl -fsSL https://antigravity.google/cli/install.sh \| bash` | Run `agy` (paste auth code), or save a Gemini key in **Settings → Providers → Antigravity → API key** (writes `"modelProvider": "gemini"` automatically). If configuring manually, set `"modelProvider": "gemini"` in `~/.gemini/antigravity-cli/settings.json` and pass `GEMINI_API_KEY` to the Bellwood daemon via `Environment=` or `EnvironmentFile=` in the `systemd --user` unit file (exporting it in a shell after the service starts will not reach the daemon) |
| Pi (`pi`) | `curl -fsSL https://pi.dev/install.sh \| sh` | Run `pi`, then `/login` |
| DeepSeek Harness (`dsh`) | `npm install -g @deepseek-ai/dsh@0.2.2-rc.1` | Write `DEEPSEEK_API_KEY=<key>` to `~/.dsh/.env` |
| Cursor (`cursor-agent`) | `curl https://cursor.com/install -fsS \| bash` | `cursor-agent login` |
| OpenCode (`opencode`) | `curl -fsSL https://opencode.ai/v2/install \| bash` | `opencode auth login`, or set `OPENCODE_API_KEY` |
| Kimi Code (`kimi`) | `curl -fsSL https://code.kimi.com/kimi-code/install.sh \| bash` | `kimi login` (device code) |

When resolving CLI binaries on Linux (`src/shared/paths.ts` `linuxInstallDirs`), the daemon checks `AGENT_HUB_<VENDOR>`, then `PATH`, then `~/.local/bin`, `~/.npm-global/bin`, `/usr/local/bin`, and `/home/linuxbrew/.linuxbrew/bin`.

## 3. Run as a `systemd --user` service

Create `~/.config/systemd/user/agent-hub.service`:

```ini
[Unit]
Description=Bellwood daemon (agent-hub)

[Service]
WorkingDirectory=%h/agent-hub
Environment=PATH=%h/.local/bin:%h/.npm-global/bin:/usr/local/bin:/usr/bin:/bin
ExecStart=/usr/bin/env node src/daemon/main.ts
Restart=on-failure
RestartSec=5
TimeoutStopSec=40

[Install]
WantedBy=default.target
```

Enable the service and keep it running after SSH logout:

```sh
systemctl --user daemon-reload
systemctl --user enable --now agent-hub
loginctl enable-linger "$USER"
journalctl --user -u agent-hub -f
```

Keep `AGENT_HUB_HOME` (`~/.agent-hub` by default) short enough that `<AGENT_HUB_HOME>/run/hub.sock` stays under the `103`-byte Unix domain socket path limit. If you run more than one Bellwood instance on the same Linux host, give each service its own `AGENT_HUB_HOME` (each daemon acquires an exclusive lock at `<AGENT_HUB_HOME>/state/lock` and exits with `DaemonAlreadyRunningError` if two services share a data directory) along with distinct `AGENT_HUB_PORT` (`4317` by default) and `FUSA_MESH_PORT` (`4320` by default; `0` asks the OS for a free port) values in each unit file. Note that multiple instances under the same OS user still share `~/.gemini/antigravity-cli/settings.json` (`modelProvider`) when using Antigravity. When running under `systemd` (`INVOCATION_ID` set), `hub self-reload [--build]` drains active turns (up to `SELF_RELOAD_DRAIN_MAX_MS`) and exits with code `75` (`apps/desktop/contract.json`) so `Restart=on-failure` launches the updated daemon cleanly.

## 4. Connect from your laptop or phone

- **Account mesh (recommended)**: Run `node src/mesh/main.ts login` on the server, sign in to the same GitHub account on your Mac or Windows desktop, and confirm the six-digit verification code. For a non-default or multi-instance service, pass that instance's `AGENT_HUB_HOME`:
  ```sh
  AGENT_HUB_HOME=/path/to/data-dir node src/mesh/main.ts login
  ```
- **Feishu**: Run `node src/feishu/main.ts connect` (or `AGENT_HUB_HOME=/path/to/data-dir node src/feishu/main.ts connect` for a non-default instance) and scan the QR code in Feishu on your phone. Omitting `AGENT_HUB_HOME` makes both `mesh` and `feishu` CLIs access the default `~/.agent-hub/run/admin.sock` and `~/.agent-hub/state/ui-token`.
- **Direct SSH port forward (standalone web access)**:
  ```sh
  ssh -N -L 4317:127.0.0.1:4317 user@server
  ```
  Use the **same local port** as that instance's `AGENT_HUB_PORT` (`4317` by default; for additional instances use `-L <port>:127.0.0.1:<port>`) so `Host` and `Origin` port validation succeeds, then open `http://127.0.0.1:<port>/auth?token=<token>` with the token from `<AGENT_HUB_HOME>/state/ui-token` (defaulting to `~/.agent-hub/state/ui-token`). The `systemd` unit log (`journalctl --user -u <unit>`) shows the port and token file path but never the token itself.

## 5. Platform differences summary

| Capability | macOS | Windows | Linux |
| --- | --- | --- | --- |
| Desktop shell | Native Swift (`Bellwood.app`) | Native Rust + Tauri 2 (`fusa-desktop.exe`) | Headless daemon + browser, mesh, or Feishu |
| Worker OS sandbox | `sandbox-exec` (`seatbelt`) | `fusa-run.exe` Job Object + restricted token + NTFS ACLs + Win11 24H2+ MXC | `bubblewrap` (`bwrap`) + `/etc/apparmor.d/bwrap` |
| Agent IPC | `run/hub.sock` (`<= 103` bytes) | Named pipe (`\\.\pipe\...`) | `run/hub.sock` (`<= 103` bytes) |
| Folder picker & reveal | `NSOpenPanel` / `osascript` / `open` | `tauri-plugin-dialog` / `explorer.exe` | Hidden in UI; enter absolute path and download files |
| Sleep inhibition | `/usr/bin/caffeinate -i -w <pid>` | `SetThreadExecutionState` | None (always-on server) |

## Developer check for process exit

On a trusted Linux x86_64 checkout with project dependencies, run `sh test/linux/run.sh host` as an ordinary user. The check uses the existing Ubuntu sandbox setup, system C compiler and headers, Python 3, Git, an executable `/tmp`, and a kernel with pidfds, `close_range` and readable procfs. The Ubuntu check runs it once on shard 2/4. Inside a restricted Worker, `sh test/linux/run.sh` covers only the cases without nested bubblewrap.

The test builds a one-launch observer and a negative control in separate ignored directories under `apps/linux/build/`. For a standalone development build, `sh apps/linux/build.sh` prints the build ID and SHA-256. The caller must supply this identity from the trusted build. The observer resolves it relative to the application source and executes the checked file descriptor. Ordinary launches have no build or installation step for this helper. Release packaging and platform support remain separate work.

The printed evidence directory contains a temporary Git repository, synthetic process output and `replay.log`. Both negative controls must detect release while a writer holds the lock. In the host case the wrapped command returns 42, its writer can still write a second time, and the observer waits for the writer to exit. A lost channel or observer leaves the result unknown. Even a verified empty tree covers only that launch and grants no permission to reuse a worktree or release a resource.

Run `sh test/linux/dispatch.sh host` on the same host for the Worker integration check. It starts temporary daemons with a fake vendor and injects the observer for new, independent, writable worktrees with the outer sandbox. The PM receives a warning about uncommitted changes after a monitored status check. The test ends one Worker during setup and another after model output. Both must wait for the checkout hook and setup writers to release their locks before sealing. Shard 2/4 runs both host checks. Without `host`, the dispatch script exercises the handlers, process controls and two daemon restarts locally and skips the sandboxed dispatches. Keep the temporary homes private.
