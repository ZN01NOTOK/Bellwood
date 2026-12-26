<div align="center">

<img src="docs/screenshots/icon-256.png" width="112" alt="Bellwood">

# Bellwood

### 只需要一个会话，建立让人信任的多 Agent 工作流。

每个项目一条连续对话，把不同厂商的编码 Agent 放进隔离工作区并行推进；一个入口统筹所有电脑，免服务器直连飞书。

**[项目经理](#一个会话管住整个项目)** &nbsp;&nbsp;&nbsp; **[跨设备与飞书](#一个入口管所有项目也能直连飞书)** &nbsp;&nbsp;&nbsp; **[快速开始](#快速开始)** &nbsp;&nbsp;&nbsp; **[安全与声明](#安全边界与声明)** &nbsp;&nbsp;&nbsp; [English](README.md)、**简体中文**

<br>

<img src="docs/screenshots/readme/workspace-zh.png" width="900" alt="Bellwood 工作台：左侧总助与按电脑分组的项目列表、中间项目经理连续对话与实时进度清单及拍板卡，右侧工作面板（Active、Completed、Info）同时推进多条并行任务流图">

</div>

<br>

如果你平时只在一个仓库里开一个终端跑单个 Agent 就够用，不需要 Bellwood；当你同时推进多件事、混用多家工具，又不愿整天帮它们收拾烂摊子，这就是为你做的。

## 一个会话，管住整个项目

你只和一位**项目经理（PM）**对话，不用再自己开一堆终端、盯着哪个窗口卡住，或在换工具时把项目规矩重讲一遍。

- **越用越懂项目，聊再久也不忘事**。项目的架构约定、偏好和踩坑记录自动沉淀在本地 Markdown 笔记里，点对话上方的项目经理名字打开资料页，随时查看或修改。对话变长时，系统在后台静默整理交接并换上干净新会话；某家额度用完，点一下切到另一家模型，带着上下文接着干，对话和进度都不会断。
- **多条任务并行推进，只在该你拍板时开口**。复杂需求拆成多步并行执行，右侧工作面板按事项列出待你拍板（**Needs you**）、进行中（**In progress**）与最近交付（**Recent**），和对话里的实时进度清单同步呈现进展；每个改代码的子任务都在各自隔离的工作副本里动手，互不覆盖。顺着做完自动交下一棒，只在遇到分叉、跑偏或出错时弹出带推荐项的拍板卡。
- **接入 8 家不同工具，底层统一托底不跑崩**。支持 **Claude Code** (`claude`)、**Antigravity** (`agy`)、**Codex** (`codex`)、**Pi** (`pi`)、**DeepSeek Harness** (`dsh`)、**Cursor** (`cursor-agent`)、**OpenCode** (`opencode`) 和 **Kimi Code** (`kimi`)，全程用你自己的账号或 API Key 在本机运行。各家工具的底层协议、限额报错、中断和恢复脾气完全不同，单用时容易卡死或留下半截烂摊子。Bellwood 在底层把这些差异全部收平：每步结果先记进本地账本再往下走，电脑重启或中途断线也能稳稳接上；点停止就干净收掉整棵后台进程，不留僵尸任务；系统级沙箱把改代码的子任务锁在自己的目录里，读不到令牌和隐私文件；只读子任务的读权限与项目经理一致，但哪儿也写不了。在设置页的 **Capabilities** 与 **Resources** 中，还能按项目管好外接能力并一键清理遗留副本和后台进程。

<div align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/readme/pm-workers-zh-dark.svg">
  <img src="docs/screenshots/readme/pm-workers-zh.svg" width="900" alt="项目经理管理多厂商 Worker 技术架构：PM 会话经 hub.sock 写入 SQLite WAL 账本与 DAG 调度器，通过统一驱动与异常托底层调度独立 worktree 与原生 OS 沙箱内的并行 Worker">
</picture>
</div>

## 一个入口管所有项目，也能直连飞书

项目分散在笔记本、台式机和服务器上时，**总助（Router）**是侧栏置顶的全局待办台，直接喊项目名字就能问进展、派任务，不用记它在哪台电脑、哪个目录。

- **多台电脑互联，但不碰你的代码**。设备配对很简单，连上后同一局域网直接互通，跨网自动走端到端加密中转——中转服务器看不到内容，代码、聊天记录和密钥始终留在你自己电脑上，也不用开公网端口或配隧道。
- **直连飞书，不用自己搭服务器**。在 **Settings → Channels** 里点击扫码即可创建并绑定机器人，Bellwood 从你电脑主动向外建立长连接，不需要域名、公网 IP 或云主机。所有电脑共用同一个机器人：主力笔记本合盖离线，另一台在线电脑会自动接手，断网重连后补齐漏掉的消息。单聊找总助处理全局待办，每个项目自动建专属群；拉进同事后默认只读旁观，需要协作时 `@` 机器人即可开工，并把截图和拍板卡直接发回群里。

<div align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/readme/architecture-zh-dark.svg">
  <img src="docs/screenshots/readme/architecture-zh.svg" width="900" alt="Bellwood 整机架构：三端桌面与网页入口、mTLS 多设备组网、飞书出站长连接经本机守护进程调度 8 家本机编码 CLI">
</picture>
</div>

<br>

<div align="center">
<img src="docs/screenshots/readme/router-zh.png" width="900" alt="总助 Router 全局工作台：汇总多台电脑的待拍板卡片与跨设备进度答复">
</div>

<br>

<div align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/readme/feishu-group-zh-dark.svg">
  <img src="docs/screenshots/readme/feishu-group-zh.svg" width="900" alt="飞书团队群聊协作流程：平时讨论静默缓冲，@机器人 触发本机隔离改码与验证，回传截图与拍板卡">
</picture>
</div>

## 快速开始

### 1. 下载桌面安装包（未签名预览版）

从 **[GitHub Releases](https://github.com/ZN01NOTOK/Bellwood/releases/latest)** 下载：

| 平台 | 安装包 | 校验文件 |
| :-- | :-- | :-- |
| **macOS 13+**（Apple 芯片，内置运行环境与守护进程） | [`Bellwood-macos-arm64.dmg`](https://github.com/ZN01NOTOK/Bellwood/releases/latest/download/Bellwood-macos-arm64.dmg) | [`.sha256`](https://github.com/ZN01NOTOK/Bellwood/releases/latest/download/Bellwood-macos-arm64.dmg.sha256) |
| **Windows x64**（推荐 Windows 11；免管理员、免 WSL 2，内置运行环境） | [`Bellwood-windows-x64-setup.exe`](https://github.com/ZN01NOTOK/Bellwood/releases/latest/download/Bellwood-windows-x64-setup.exe) | [`.sha256`](https://github.com/ZN01NOTOK/Bellwood/releases/latest/download/Bellwood-windows-x64-setup.exe.sha256) |

两个安装包目前为未签名预览版，首次打开需系统放行：**macOS** 拖入「应用程序」打开一次点「完成」，再到「系统设置 → 隐私与安全性」点「仍要打开」；**Windows** 在 SmartScreen 点「更多信息 → 仍要运行」（如需并行 git worktree，可在 **Settings → Providers** 安装 Git for Windows 或执行 `winget install --id Git.Git -e --source winget`）。

<details>
<summary><b>校验文件与构建溯源验证</b></summary>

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

### 2. 安装并登录至少一家 Agent CLI

打开 **Bellwood** 并进入 **Settings → Providers**（首次启动如无可用 CLI 会自动打开），点击对应厂商右侧的 **Install** 和 **Sign in...** 登录你已有的账号或 API Key 即可。未指定厂商时，Bellwood 会自动选用本机第一个可用的 CLI。

<details>
<summary><b>在终端手动安装与登录各家 CLI</b></summary>

<br>

- **Claude Code (`claude`)**：macOS/Linux 运行 `curl -fsSL https://claude.ai/install.sh | bash`，Windows PowerShell 运行 `irm https://claude.ai/install.ps1 | iex`；登录运行 `claude auth login`。
- **Antigravity (`agy`)**：macOS/Linux 运行 `curl -fsSL https://antigravity.google/cli/install.sh | bash`，Windows PowerShell 运行 `irm https://antigravity.google/cli/install.ps1 | iex`；运行 `agy` 登录，或优先在 **Settings → Providers → Antigravity → API key** 中保存 Gemini API Key（Bellwood 会代存 `GEMINI_API_KEY` 并在 `~/.gemini/antigravity-cli/settings.json` 自动写入 `"modelProvider": "gemini"`；注意同一系统用户下运行多个 Bellwood 实例会共享该配置文件）。若改为手动配置，须在 `~/.gemini/antigravity-cli/settings.json` 将 `modelProvider` 设为 `"gemini"`，并把 `GEMINI_API_KEY` 注入 Bellwood 守护进程环境（启动 Bellwood 后再在终端临时 `export` 不会生效；Linux `systemd --user` 需写入 unit 文件的 `Environment=` 或 `EnvironmentFile=`）。
- **Codex (`codex`)**：macOS/Linux 运行 `curl -fsSL https://chatgpt.com/codex/install.sh | sh`，Windows 运行 `npm install -g @openai/codex`；登录运行 `codex login`（无浏览器服务器用 `codex login --device-auth`）。
- **Pi (`pi`)**：macOS/Linux 运行 `curl -fsSL https://pi.dev/install.sh | sh`，Windows PowerShell 运行 `irm https://pi.dev/install.ps1 | iex`（或 `npm install -g --ignore-scripts @earendil-works/pi-coding-agent`）；运行 `pi` 后输入 `/login`。
- **DeepSeek Harness (`dsh`)**：运行 `npm install -g @deepseek-ai/dsh@0.2.2-rc.1`，运行 `dsh` 或向 `~/.dsh/.env` 写入 `DEEPSEEK_API_KEY=<key>`。
- **Cursor (`cursor-agent`)**：macOS/Linux 运行 `curl https://cursor.com/install -fsS | bash`，Windows PowerShell 运行 `irm 'https://cursor.com/install?win32=true' | iex`；登录运行 `cursor-agent login`。
- **OpenCode (`opencode`)**：macOS/Linux 运行 `curl -fsSL https://opencode.ai/v2/install | bash`，Windows 运行 `npm install -g @opencode/cli`；登录运行 `opencode auth login`，或在 **Settings → Providers** 填入 OpenCode Zen Key（`OPENCODE_API_KEY`）。
- **Kimi Code (`kimi`)**：macOS/Linux 运行 `curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash`，Windows PowerShell 运行 `irm https://code.kimi.com/kimi-code/install.ps1 | iex`（或在 Node.js 22.19+ 下运行 `npm install -g @moonshot-ai/kimi-code`）；登录运行 `kimi login`，或在 **Settings → Providers** 填入 Kimi 开放平台 API Key。

</details>

### 3. 创建第一个项目经理并发送需求

点击侧栏目标电脑旁的 `+` 打开 **New project manager**，填写项目名称，在 **Main folder** 中选择你的仓库目录（Linux 下直接输入绝对路径），点击 **Create** 即可发送第一条需求。

<details>
<summary><b>接入飞书、Linux 与多电脑组网（可选）</b></summary>

<br>

- **飞书机器人与项目群**：在桌面或网页端打开 **Settings → Channels**，点击 **Show QR code** 用飞书扫码创建机器人，再将页面显示的 6 位绑定码私聊发给机器人即可绑定主人并自动建好项目群；同页也支持手动填写 App ID / App Secret、调整各项目群的触发方式与访客权限、重新对齐与断开（多台已配对电脑时，同页按电脑分组列出各自的项目群，并可在 **Hub order** 调整由哪台电脑承载机器人）。无桌面终端或脚本化场景也可通过内置命令行配置（将 `connect` 换为 `status` 可查看绑定状态）：
  - **macOS 安装包（`Bellwood.app`）**：
    ```sh
    /Applications/Bellwood.app/Contents/Resources/runtime/node/bin/node /Applications/Bellwood.app/Contents/Resources/runtime/daemon/src/feishu/main.ts connect
    /Applications/Bellwood.app/Contents/Resources/runtime/node/bin/node /Applications/Bellwood.app/Contents/Resources/runtime/daemon/src/feishu/main.ts status
    ```
  - **Windows 安装包（`Bellwood-windows-x64-setup.exe`，PowerShell）**：
    ```powershell
    & "$env:LOCALAPPDATA\Bellwood\node\node.exe" "$env:LOCALAPPDATA\Bellwood\daemon\src\feishu\main.ts" connect
    & "$env:LOCALAPPDATA\Bellwood\node\node.exe" "$env:LOCALAPPDATA\Bellwood\daemon\src\feishu\main.ts" status
    ```
  - **Linux 或源码目录**：在仓库根目录执行 `node src/feishu/main.ts connect` 扫码接入，或执行 `node src/feishu/main.ts status` 查看绑定状态。
- **多台电脑组网**：内置官方公共盲中继与 GitHub Device Flow Client ID，在每台电脑的 **Settings → Computers** 登录同一个 GitHub 账号并核对两端六位数字码即可互信。自建中继时通过 `FUSA_RELAY_URL` 和 `FUSA_GITHUB_CLIENT_ID` 覆盖。
- **Linux 常驻守护进程**：以 `systemd --user` 服务运行，并执行一次 `sudo scripts/linux-sandbox-setup.sh` 配置 `bubblewrap`。详见 [Linux 部署指南](docs/linux.md)。

</details>

<details>
<summary><b>从源码构建、环境变量与内置 hub 命令参考</b></summary>

<br>

需要 **Node.js >= 24.12**（原生执行 `.ts` 并内置 `node:sqlite`）、**pnpm 10** 与 **git**。仓库包名、`~/.agent-hub` 默认目录与 `fusa-*` crate 保留兼容命名以支持零迁移升级，详见 [docs/README.md](docs/README.md#naming-lineage)。

```sh
git clone https://github.com/ZN01NOTOK/Bellwood.git
cd agent-hub
pnpm install --frozen-lockfile
pnpm start                          # 构建 dist/web 并在 127.0.0.1:4317 启动守护进程
```

- **构建 macOS 应用**：`pnpm build && bash scripts/build-mac-app.sh --install`（独立打包加 `--dist`，详见 [docs/releasing.md](docs/releasing.md#macos-packaging)）。
- **构建 Windows NSIS 安装包**（需 Rust `x86_64-pc-windows-msvc` 与 VS C++ Build Tools）：
  ```powershell
  pnpm install --frozen-lockfile
  pnpm build
  cargo build --release --manifest-path apps/windows/Cargo.toml --workspace --bins --locked
  node scripts/stage-win-runtime.ts --out-dir apps/windows/crates/fusa-desktop/staged-runtime --helpers-dir apps/windows/target/release --target-os win32
  cd apps/windows/crates/fusa-desktop
  ..\..\..\..\node_modules\.bin\tauri build --bundles nsis --config tauri.bundle.conf.json -- --locked
  ```

**常用环境变量（全部可选）**

| 变量名 | 默认值 | 说明 |
| :-- | :-- | :-- |
| `AGENT_HUB_HOME` | `~/.agent-hub` | 数据目录（账本、令牌、worktrees、上传附件、日志、PM 记忆）。macOS/Linux 需控制在 103 字节内；Windows 使用命名管道。 |
| `AGENT_HUB_PORT` | `4317` | 本机网页端口，仅监听 `127.0.0.1`。设为 `0` 由系统分配空闲端口。 |
| `FUSA_MESH_PORT` | `4320` | 账号组网局域网双向 TLS 监听端口。设为 `0` 由系统分配空闲端口。 |
| `AGENT_HUB_CLAUDE`、`AGENT_HUB_AGY`、`AGENT_HUB_CODEX`、`AGENT_HUB_PI`、`AGENT_HUB_DEEPSEEK`、`AGENT_HUB_CURSOR`、`AGENT_HUB_OPENCODE`、`AGENT_HUB_KIMI` | `claude`、`agy`、`codex`、`pi`、`dsh`、`cursor-agent`、`opencode`、`kimi` | 覆盖各家 CLI 的命令名或可执行文件路径（支持 `~/` 展开）。 |
| `AGENT_HUB_DEFAULT_MODEL` | 未设置 | 首次启动自动创建初始项目经理时使用的默认模型。 |
| `FUSA_RELAY_URL`、`FUSA_GITHUB_CLIENT_ID` | 官方默认 | 覆盖自建中继地址或自建 GitHub OAuth App Client ID。 |
| `AGENT_HUB_REPO_DIR`、`AGENT_HUB_NODE` | `Info.plist` 内置值 | 仅源码编译的 `Bellwood.app`：运行时覆盖仓库目录或 Node 路径。 |

**项目经理内置的 `hub` 命令**（平时只需自然语言对话，由项目经理在后台自动调用）：

```sh
hub graph create --stdin                                   # 声明自动交棒的多步任务流图
hub worker start --title "..." --stdin                     # 派单个 Worker 进入独立 git worktree
hub ask --option "A" --option "B" --recommended A --stdin  # 挂出带推荐项的拍板卡
hub trigger add --name "..." --on "hub clock --daily 09:00" --stdin  # 到点叫醒项目经理
hub trigger add --name "..." --on "..." --once --stdin     # 外部命令有结果时叫醒项目经理
hub trigger test --event report --status done              # 按历史交回试算，不发提醒
hub trigger add --name "核对进展" --event report --status done --stdin  # 随完成汇报提醒项目经理
hub help trigger                                           # 查看事件筛选、提醒方式和脚本权限
hub caps                                                   # 查看当前项目可用的外接能力
```

</details>

## 安全边界与声明

### 权限与沙箱边界

- **普通 Worker**：在系统原生沙箱内（macOS `sandbox-exec`、Linux `bubblewrap`、Windows `fusa-run.exe`）运行，受保护根目录下只能写入自己的工作副本，读不到数据目录中的账本、令牌与私钥，也不能连接管理接口（详见 [docs/write-scope.md](docs/write-scope.md)）。
- **只读 Worker**：除私有临时目录和必要厂商运行路径外全盘禁写，读权限与项目经理一致（含数据目录与本机凭据）（详见 [docs/write-scope.md](docs/write-scope.md#read-only-worker-isolation)）。在 Windows 11 24H2 及更新版本且能力探测通过时，所有厂商的只读 Worker（含 `codex` 与 `claude`）均使用 Bellwood 外层 `@microsoft/mxc-sdk` ProcessContainer。当 MXC 不可用但 `fusa-run.exe` 可用时，只读厂商 Worker 会降级为 `fusa-run.exe --sandbox worker --worker readonly`（内核锁死数据目录与各 worktree 不可写，且仍读不到数据目录），并在 Git 仓库下自动使用一次性 detached worktree（未传 `--no-worktree` 时；侧聊与非 Git 目录保持主目录）、叠加 `pre-push` 禁推钩子与厂商工具层只读拦截，工作台会明确标示 `Worktree RO` 或 `Tool-level RO`。直接执行裸 shell 命令的 `hub trigger --on`、事件检查 `--check` 与 stdio MCP 注解探测仍严格要求 MXC 并在缺失时失败关闭；若 `fusa-run.exe` 本身不可用，全部 Worker 依然失败关闭。
- **需人工确认的桌面操控例外（仅 macOS）**：明确挂载 Computer Use 能力的 Worker 可申请 `--no-outer-sandbox` 以避开嵌套沙箱冲突，但必须等待你在网页端当面点击批准后才开工，且每次控制新的桌面应用都需逐应用批准，该 Worker 结束即失效。
- **项目经理与本机网络**：项目经理以当前系统用户身份运行，不进外层沙箱；本机网页默认仅监听 `127.0.0.1`。完整威胁模型与私密漏洞报告渠道见 [SECURITY.md](SECURITY.md)。

### 厂商服务条款说明

Bellwood 不代理也不转售模型 API，仅在你本机用**你自己的账号或 API Key** 调用各家官方 CLI。使用前请自行确认所用订阅条款，本项目无法替任何厂商背书：

- **Google Antigravity (`agy`)**：[Google Antigravity 附加条款](https://antigravity.google/terms/)第 6 条禁止使用第三方软件、工具或服务访问该服务，违规可能导致账号被暂停或终止。Google 尚未明确本机无头调用官方 `agy` CLI 是否适用此条，请将其视为真实风险自行决定。
- **其他厂商**：[Claude Code](https://code.claude.com/docs/en/legal-and-compliance)、[Codex](https://openai.com/policies/row-terms-of-use/)、[Pi (MIT)](https://pi.dev)、[DeepSeek Harness (MIT)](https://cdn.deepseek.com/policies/en-US/deepseek-open-platform-terms-of-service.html)、[Cursor](https://cursor.com/terms-of-service)、[OpenCode (MIT)](https://opencode.ai)、[Kimi Code](https://www.kimi.com/code/docs/)。

### 参与贡献与许可证

贡献规范见 [CONTRIBUTING.md](CONTRIBUTING.md)，用户指南、架构文档与第三方依赖说明见 [docs/README.md](docs/README.md) 与 [docs/dependencies.md](docs/dependencies.md)。像素水果史莱姆与提示铃图标由 [`src/shared/slimes.ts`](src/shared/slimes.ts) 渲染生成。本项目采用 [MIT](LICENSE) 许可证发布。
