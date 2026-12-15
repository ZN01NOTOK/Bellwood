# Changelog

Each `## vX.Y.Z` section becomes the GitHub release notes of that version and of its `vX.Y.Z-rc.N` candidates, followed by `.github/release-downloads.md`. A release tag fails until its version has a section here. See [Releasing](docs/releasing.md#releasing).

## v0.6.0

- 在 **Settings → General → Theme** 选择 Carbon 深色主题。已有主题选择保持不变，新用户默认使用 Original。工作图保留静态概览和行首状态图标，去掉重复的状态标签。加载和上传时原位显示进度，支持系统减弱动态效果。
- 三套主题都支持图片原位重试。慢图加载时保留位置，网络故障可重试，只有确认存储副本已删除才显示过期。上传失败保留草稿和附件。
- Windows 严重缺陷修复与只读降级：解除 Codex 项目经理调用 `hub` 命令的拦截，从子进程 `PATH` 中移除裸露的辅助目录并直接回报 `hub.exe` 的系统错误；修复多厂商在 Windows 下的路径、引号、环境变量、钩子脚本与 `fusa-run.exe` 控制管道隔离问题，并为桌面端加载失败补充重试恢复。在不支持 MXC 容器的 Windows 环境（如 Windows 10 或家庭版）上，只读厂商 Worker 会自动降级到 `fusa-run.exe` 只读受限令牌配合一次性独立 worktree 与厂商工具层只读拦截，并在界面以 `Worktree RO` / `Tool-level RO` 如实标示；`hub watch --until` 等裸命令场景继续严格要求 MXC，并完整透传沙箱报错原因。
- 多厂商只读与沙箱加固：全厂商只读会话统一按工具目录检查结果拦截非只读 MCP 工具，并支持在外层沙箱内复用本地缓存的 `npx` MCP 服务与 Chromium DevTools。修复 Codex 在 Linux `bwrap` 只读配置与禁用插件 MCP 时的启动失败、Pi 只读启动隔离 `PI_CODING_AGENT_DIR`、Antigravity 按会话隔离启动 MCP，以及 macOS 只读沙箱内的 PTY 创建与符号链接路径处理；同时将 Router 权限与项目经理对齐并移除其外层沙箱限制。
- 系统代理跟随：守护进程自动跟随系统代理（优先读取代理环境变量，再按平台读取 macOS `scutil --proxy` 或 Windows Internet Settings）。中继控制与数据连接、飞书长连接与开放平台接口、Web 推送，以及派发出的子进程与 MCP 探测都会走代理，开启 VPN 或桌面系统代理也能稳定连上中继并保持跨电脑协作；本机回环、内网地址、`NO_PROXY` 例外和局域网点对点直连继续直连。
- 全账号统一 **Settings** 与远端登录：**Settings** 默认锁定当前电脑，换用统一的卡片布局与内嵌详情页（含 **Providers** 账号管理、登录表单与可展开的 **Vendor sync** 预览）；在 **Providers**、**Capabilities** 和 **Resources** 中可按需切换目标电脑，不再因侧栏选中远端设备而误改其他电脑。新增一次性本机回环桥接与无头远端 OAuth 支持，可在当前浏览器直接完成另一台电脑的厂商登录；支持按需检测账号切换、中止认证死循环，并在 `hub models` 中按配额桶展示额度与登录状态。
- 飞书多台电脑共用：**Settings → Channels** 跨账号汇总全部电脑的飞书机器人状态，任意一台电脑上都可查看连接与同步状态、在设备卡片中调整飞书 Hub 接管顺序、按电脑调整项目群策略并重新同步；断开记录持久化同步，避免旧设备回写陈旧配置，恢复连接后也会自动清除过期的错误横幅。
- 换代交接、汇报瘦身与缓存优化：重构系统提示词为四段缓存友好结构，并静态化 Worker 系统提示与开工消息前缀，提高提示词前缀缓存命中率。精简 Worker 汇报协议、自动采集工作区 `HEAD` 提交并异步生成交接导航清单；图外 Worker 回报完成后会自动提醒项目经理按需收工或用任务图串联后续步骤，并在手册中明确任务图的自动流转与独立审查优势；Worker 详情默认展示摘要、问题与文件，长正文折叠在 **Details** 中按需展开，大体积交付物自动投影瘦身。Antigravity 改用同会话封存前只读换代交接，并改进 ACP 模型校验、中途插话打断提示与后台任务状态展示；托管 Claude 项目经理自动压缩窗口提升至 1M。
- 项目经理记忆、角色、侧聊与项目终端：取消项目经理双模式区分，将性格设定统一为 **Memory**（`hub memory show/set`），新增项目级 `shared/` 共享记忆区、按角色引用投影、跨角色漂移审计与内联 **+ Index** 操作；新增项目级 Worker 角色（`hub role` / `--role`）与掩码编辑的私有 `.env` 注入。新增只读侧聊（Side chat）与按需展开的底部项目终端（支持在侧聊讨论后一键回传结论，项目经理也可通过 `hub terminal` 复用终端）；未绑定目录的项目经理同样支持侧聊与主目录终端。
- 无边框看图窗与桌面视觉升级：聊天附件、汇报交付物、待发图片与项目文件图片均改为在深色半透明遮罩上居中悬浮的无边框看图窗打开，支持滚轮或双指缩放、拖拽平移、双击切换适配与 1:1、键盘快捷键（`+` `-` `0` `1` `Esc`）与点击空白处关闭，并保留下载、在访达中显示和打开操作。桌面端统一阅读字号、固定 **Settings** 页眉并重构 **Info** 与右侧全部工作面板；任务图升级为二维流程画布并统一九态图标与配色，右侧新增项目文件浏览器与随主题切换的预览，输入框支持待发图片缩略图。
- 更顺滑的流式输出与交互细节：对话回复改用解耦增量通道、自适应帧率调度与分块记忆化 Markdown，长回复输出更流畅，调整窗口大小或切换面板时不再误取消底部自动跟随；清洗模型输出中的 NUL 等不可见控制字符并丢弃纯空白正文，避免历史消息、Router 回复与流式气泡出现空块或乱码；持久健康告警支持一键关闭。
- 仓库迁到 [`ZN01NOTOK/Bellwood`](https://github.com/ZN01NOTOK/Bellwood)：更新检查、下载链接与文档都改用新地址，旧地址会自动跳转，已安装的旧版本照常能检查到更新。

### English

- Choose Carbon in **Settings → General → Theme** for a dark workspace. Existing selections stay in place and new profiles start on Original. Task graphs keep static Overview nodes and leading status icons while dropping duplicate labels. Loading and uploads show inline feedback that respects reduced motion.
- Retry images in place across all three themes. Slow images reserve space, network failures offer a retry, and only confirmed missing copies show as expired. Failed uploads keep the draft and attachments.
- Critical Windows fixes and read-only fallback: unblocked Codex Project Manager `hub` calls, removed the bare helper directory from child `PATH`, and surfaced real OS errors from `hub.exe`. Fixed cross-vendor Windows defects across paths, quoting, environment handling, hook scripts, `fusa-run.exe` control-pipe isolation, and desktop retry recovery on WebView errors. On Windows machines without MXC support (such as Windows 10 or Home editions), read-only vendor Workers now fall back to a non-writable `fusa-run.exe` restricted token with a disposable detached worktree and vendor tool-level read-only guards, shown honestly as `Worktree RO` or `Tool-level RO` pills in the UI. Shell-only surfaces such as `hub watch --until` stay strictly MXC-only, and sandbox failure reasons are preserved end to end.
- Multi-vendor read-only and sandbox hardening: read-only sessions across all eight vendors now gate MCP calls against inspected tool catalogs, and cached `npx` MCP servers plus Chromium DevTools start reliably inside outer OS sandboxes. Fixed Codex Linux `bwrap` read-only profiles and startup with plugin MCP disabled, isolated `PI_CODING_AGENT_DIR` for read-only Pi launches, isolated per-session startup MCP servers for Antigravity, and fixed macOS read-only PTY creation and symlink handling. Router permissions now match Project Managers without an outer OS sandbox.
- OS system proxy support: the daemon now follows the system proxy (checking proxy environment variables first, then macOS `scutil --proxy` or Windows Internet Settings). Relay control and data WebSockets, Feishu HTTP and long connections, Web Push, and spawned child processes and MCP probes route through the proxy so Bellwood reaches the relay and keeps multi-computer sync working behind a VPN or desktop proxy, while loopback, private networks, `NO_PROXY` entries, and LAN peer connections remain direct.
- Unified **Settings** and remote sign-in: **Settings** now stays scoped to this computer with a unified card layout and in-sheet detail panes (including **Providers** account switching, inline sign-in cards, and expandable **Vendor sync** previews). **Providers**, **Capabilities**, and **Resources** share a computer picker so a remote selection in the sidebar no longer targets the wrong machine. A one-shot local loopback bridge and headless remote OAuth let you sign in a vendor on another computer from the current browser; on-demand credential revision checks detect account switches and stop auth retry loops, and `hub models` reports per-bucket quota and auth status.
- Shared Feishu across computers: **Settings → Channels** aggregates Feishu status across all computers in the account. From any machine you can inspect each computer's connection and sync state, reorder the Hub takeover priority, adjust per-group policies, and resync per computer. Disconnect state persists across peers to prevent stale overwrites, and stale error banners clear automatically on recovery.
- Handover, slimmer reports, and prompt cache optimization: reshaped system prompts into four cache-ordered sections and staticized the Worker system prompt and opening message prefix to improve prompt prefix caching. Slimmed the Worker report protocol, added automatic `HEAD` capture and async handoff navigation manifests, appended a concise end-or-graph nudge when off-graph Workers report done alongside clearer Task Graph guidance in the PM manual, collapsed long report prose behind a **Details** toggle in Worker detail, and projected oversized PM deliveries. Antigravity now uses pre-seal read-only same-session handover alongside improved ACP model validation, steer-interruption notices, and background task tracking; managed Claude Project Managers raised their auto-compact window to 1M.
- Memory, Worker roles, side chat, and project terminal: removed dual PM modes and unified personas into **Memory** (`hub memory show/set`) with a project `shared/` memory area, role-scoped projection, cross-role drift audits, and an inline **+ Index** action. Added project Worker roles (`hub role` / `--role`) and masked private `.env` injection. Added read-only PM side chats with inline return to the main thread and a collapsible bottom project terminal (also reusable by PMs via `hub terminal`); project-less PMs now support side chat and a home terminal too.
- Frameless image lightbox and desktop visuals: chat attachments, report deliverables, staged uploads, and project file images now open in a frameless lightbox floating over a deep scrim, with wheel and pinch zoom, drag pan, double-click Fit/1:1 toggle, `+` `-` `0` `1` `Esc` shortcuts, click-outside dismiss, and Download, Show in Finder, and Open actions. Unified desktop reading size, pinned **Settings** headers, redesigned **Info** and all right-hand work panels, upgraded Task Graphs to a 2D flow canvas with unified nine-state icons and palette, added a project file browser and theme-aware preview surface, and added composer image thumbnails.
- Smoother streaming and polish: decoupled delta streaming, adaptive animation-frame pacing, and block-memoized Markdown keep long replies smooth without losing bottom auto-follow on window resizes or panel toggles; invisible C0 control characters (such as NUL) are stripped and blank agent text segments are dropped across conversations, Router replies, and streaming bubbles to prevent garbled or empty entries; persistent health alerts can now be dismissed.
- Repository moved to [`ZN01NOTOK/Bellwood`](https://github.com/ZN01NOTOK/Bellwood): update checks, download links, and docs use the new address. The old address redirects, so installed versions keep finding updates.

## v0.5.0

- 在 **Settings → Channels** 点击 **Show QR code**，用飞书扫码创建机器人，再把 6 位绑定码私聊发给机器人即可绑定主人。也可以手动填写 App ID 和 App Secret，并在同一页调整项目群的触发方式和访客权限。
- 飞书访客默认只读。多台电脑交接机器人时，同一条入站消息只处理一次，接手的电脑可以重试之前处理失败的私聊。Router 恢复交付回执时也会避免重复发送。
- 工作台顶栏可以直接给 Router 发消息并查看回复。切换单栏与多栏布局时会保留当前页面和草稿，多步对话会在本轮消息里显示进度清单。
- 本机执行名额已满时，任务图会让后续步骤排队。并行审查结束后，修复步骤会沿用上游交付的工作树。项目经理可以把外部等待交给守护进程，并在有待办逾期时收到提醒。
- 命令行帮助现在会按命令列出输入限制。可以用 `hub schedule edit` 原地修改定时任务，也可以用 `hub caps` 查看可用能力。
- Computer Use 控制应用前会逐个征求用户授权。Windows 缺少所需沙箱支持时，会拒绝启动要求只读权限的会话。

### English

- Open **Settings → Channels**, select **Show QR code**, and scan it with Feishu to create a bot. Send the six-digit code to the bot in a direct message to bind your account as its owner. The same page supports manual App ID and App Secret entry and lets you set triggers and guest permissions for each project group.
- Feishu guests now start with read-only access. When another computer takes over the bot, it processes each incoming message once and can retry a failed direct message. Router also recovers delivery receipts without sending the same delivery twice.
- Message Router from the workbench top bar and read its reply there. Switching between single-column and multi-column layouts preserves the current page and draft. Multi-step turns show a progress checklist in the conversation.
- Task Graph steps queue when all local slots are in use. After parallel reviews, fix steps inherit the upstream worktree. Project Managers can hand external waits to the daemon and receive reminders about overdue items.
- CLI help now lists input limits for each command. Edit a schedule in place with `hub schedule edit` and inspect available capabilities with `hub caps`.
- Computer Use asks for permission before controlling each app. On Windows, sessions that require read-only access stop at startup if the required sandbox support is unavailable.

## v0.4.0

- 设置页新增 **Resources**（资源）面板，桌面端和手机端都可使用，并在有待决定的项目时于设置按钮上显示提示点。面板列出数据库与文件占用、遗留的 Worker 进程、临时目录，以及 `hub/*` 分支和 worktree，可逐项选择保留或清理，也可一键清理。已合并（含 squash 合并）的 `hub/*` 分支会自动清理，未合并的分支保留并提醒。
- Worker 结束后，它留下的后台进程和临时目录会自动回收，不再占用内存与磁盘。可能被其他会话共用的服务进程（如 Gradle 守护进程）不会被自动停止，只在面板里标为“可能共享”，由你决定是否停止。
- 数据库按表和文件体积双重上限自动瘦身，长期运行不再无限增长。上传文件和已发送文件即使超出体积上限，也不会删除最近 3 天内的文件。Worker 会话被清理时，提示会同时说明 14 天和 300 个两条保留上限。
- 回合结果先落盘为回执再结算。守护进程在结算途中重启或出错后，Worker 回报和后台等待状态不再丢失，也不会让会话队列卡住。浏览器在守护进程重启后重连，会重新同步最新状态，不再漏掉离线期间发生的变化。
- 升级前会校验数据库迁移文件是否齐全，缺失或被改动时拒绝启动，避免跳过迁移造成数据损坏。账本数据库改为独占打开，其他进程占着数据库时不再卡住守护进程的请求；启动时若数据库已被占用，会直接报 `ledger_locked`。
- 飞书：多台电脑各自把待决定事项和简报发到你的 Router 单聊，卡片标明项目名，点击按钮会回传给产生它的那台电脑，对方离线时给出提示。不同电脑、或同一份交付物发到项目群和 Router 单聊时，文件消息不再被飞书去重吞掉。离线补收消息改为从旧到新，不再漏掉最早的消息；离线超过 15 分钟窗口且期间有你的消息时，机器人会请你重发一次。
- 飞书里的 Router 跨中继向其他在线电脑拉取项目经理和待拍板汇总时，单独留出建立中继连接的时间预算，不再因冷连接超过 1.5 秒把在线电脑误判成离线、漏掉它的待决定事项。
- 飞书项目群里，模型报错或会话在开轮前失败时，不再删掉空状态卡而显示成“撤回了一条消息”，而是直接在卡片上写明失败原因。跨电脑转发单次超时而被暂存的消息，会在目标电脑在线时自动重试补送；后发的新消息也会等暂存消息按顺序送完，群内提示不再误报电脑离线。
- 两台电脑经中继建立连接时，接听的一方会等满整段拨号时间预算，不再因为对方的中继连接建得慢而提前挂断。对方提前放弃时，中继会立刻通知发起方，不再白等 10 秒才报“连不上”。
- 新电脑配对时，若批准方在新电脑连好中继之前就点了 **Verify**，对方连上中继或再次点击 **Verify** 时会自动补发配对消息，不再卡住等 10 分钟超时。
- 新增 `hub project review-status --account <login>`。任务图的独立审查步骤得出结论后，守护进程可用指定的 GitHub 账号，在被审提交上自动写入 `bellwood/review` 提交状态；不在 GitHub 上或没有权限的项目会安静跳过。
- 每日定时任务在设备切换时区后不再提前触发或在同一天重复运行。
- 项目经理、Worker 和 Router 现在使用你的语言回复。Windows PowerShell 下 `hub` 命令传入中文不再变成问号。
- 内置给 Agent 的提示词和审查清单不再写死只适用于本仓的做法，例如主分支叫 `main`、用 `pnpm`、托管在 GitHub、只给 macOS 与 Linux 终端的写法。换成其他语言、其他代码托管、没有 CI 或在 Windows 上的项目，同样适用。
- 安装包按锁文件构建，每个安装包都带 GitHub 溯源证明。下载后可以用 `gh attestation verify` 核对安装包的来源。

### English

- **Settings** has a new **Resources** panel on desktop and mobile, with an amber dot on the Settings button when an item needs your decision. It lists database and file usage, leftover Worker processes, temp folders, and `hub/*` branches and worktrees. Keep or discard each item, or run cleanup in one click. Merged `hub/*` branches, including squash-merged ones, are deleted automatically, and unmerged branches are kept with a reminder.
- When a Worker ends, the background processes and temp folders it left behind are reclaimed automatically. Services that other sessions may share, such as a Gradle daemon, are never stopped automatically. They show as "Possibly shared" and stop only when you choose.
- The database slims itself with per-table and file-size caps, so long-running installs stop growing without bound. Upload and delivery folders over their size cap never lose files from the last 3 days. When a Worker conversation is purged, the notice now names both limits, 14 days and 300 Workers.
- A turn's outcome is now saved as a receipt before it settles. After a daemon restart or an error mid-settlement, Worker reports and background waits are no longer lost, and the session queue no longer stalls. A browser that reconnects after a daemon restart resyncs to the latest state instead of missing changes made while it was offline.
- Before upgrading the ledger, Bellwood checks that every database migration is present and unchanged, and refuses to start otherwise instead of skipping one. The ledger opens exclusively, so another process holding the database can no longer freeze the daemon's requests, and startup reports `ledger_locked` when the database is already in use.
- Feishu: each computer posts its own decision cards and briefings to your Router 1-on-1 chat, titled with the project name. Button taps go back to the computer that raised the card, with a notice when it is offline. File messages from two computers, or the same deliverable sent to a project group and the Router chat, are no longer swallowed by Feishu's de-duplication. Catch-up after a disconnect reads oldest first so the earliest missed messages are kept. When a chat was offline longer than the 15-minute window and you wrote in the gap, the bot asks you to resend once.
- When the Router on Feishu pulls project managers and pending decisions from other online computers across the relay, it now reserves its own time budget for opening the relay connection. A cold connection that takes longer than 1.5 seconds no longer marks an online computer as offline and drops its pending decisions.
- In a Feishu project group, when the model errors or a session fails before its turn starts, the empty status card is no longer deleted and shown as "a message was recalled". The card now states the failure reason. A message held after a cross-computer forward timed out is retried automatically once the target computer is online, newer messages wait so held ones are delivered in order, and the group notice no longer wrongly reports the computer as offline.
- When two computers connect through the relay, the answering side now waits for the full dial budget instead of hanging up while the other side's relay connection is still opening. If one side gives up first, the relay tells the dialer right away, so it no longer waits 10 seconds before reporting the computer unreachable.
- When you pair a new computer and the approver taps **Verify** before the new computer has reached the relay, the pairing message is now resent as soon as it connects or the approver taps **Verify** again. Pairing no longer stalls until the 10-minute timeout.
- New `hub project review-status --account <login>`. After a Task Graph's independent review step reaches a verdict, the daemon can use the given GitHub account to write the `bellwood/review` commit status on the reviewed commit. Projects that are not on GitHub or lack permission are skipped silently.
- Daily schedules no longer fire early or run twice on one day after the device changes time zone.
- Project managers, Workers, and the Router now reply in your language. Chinese text passed to `hub` through Windows PowerShell no longer turns into question marks.
- The built-in prompts and review checklist no longer assume this repository's own setup, such as a trunk named `main`, `pnpm`, GitHub hosting, or macOS and Linux shell syntax. They hold in projects with another language, another code host, no CI, or Windows.
- Installers are built from the lockfile, and each one carries a GitHub provenance attestation. After you download one, run `gh attestation verify` to check where it came from.

## v0.3.0

- 内置编码 Agent 扩至 8 家，新增 OpenCode 与 Kimi Code，连同 Claude Code、Antigravity、Codex、Pi、DeepSeek 和 Cursor。全部厂商均支持在设置页安装与登录，并在 macOS、Windows 与 Linux 上执行系统沙箱和只读审查隔离。
- 外接能力支持按项目和插件维度管理。设置页提供全局 **Project defaults**，单个项目可在项目资料页单独覆盖开关或恢复默认设置。同一插件的 MCP 服务与技能合并为一个开关，Worker 支持 `inherit`、`none`、`custom` 三档能力挂载。
- 多设备互联内置官方公共盲中继与公开 GitHub 登录默认配置，登录同一 GitHub 账号即可跨网络建立端到端加密连接，无需自建中继。项目资料页支持配置新建 `git worktree` 时自动执行的准备命令。
- 桌面打包版支持在设置页与侧栏检查新版本，并提供安装包与校验文件直链。前端升级移除旧异步分片时页面会自动刷新一次恢复，聊天列表改用动态高度虚拟滚动，长会话只挂载可视区域消息以降低渲染开销。

### English

- OpenCode and Kimi Code join Claude Code, Antigravity, Codex, Pi, DeepSeek, and Cursor for eight built-in coding agents. Every agent supports setup in **Settings**, OS sandboxes on macOS, Windows, and Linux, and read-only review isolation.
- You can now manage external capabilities per project and per plugin. **Project defaults** sets the baseline across projects, and each project can override items from its profile page or click **Reset to Project defaults**. MCP servers and skills from the same plugin share one toggle, and Workers accept `inherit`, `none`, or `custom` capability modes.
- Bellwood includes the official public blind relay and public GitHub sign-in defaults, so devices on one account connect with end-to-end encryption without a self-hosted relay. Project profiles also accept a **Worktree setup** command that runs in each new `git worktree`.
- Bundled desktop apps check for updates in **Settings** and the sidebar, with direct installer and checksum links. Open tabs reload once when a frontend upgrade removes an older lazy chunk, and the chat list virtualizes dynamic-height rows so long threads mount only visible messages.

## v0.2.0

- Fusa 更名为 Bellwood。Apple 芯片 Mac 和 Windows x64 均可安装原生桌面应用。
- 任务流图按依赖自动推进。项目经理可以把实现和审查分给使用不同模型的 Agent。
- 飞书群可以接收任务进度、完成拍板和查看验收结果。机器人通过出站长连接工作，无需公网入站端口。
- 同一账号下的可信设备使用端到端加密互联，支持局域网直连和中继。

### English

- Fusa is now Bellwood. Native desktop apps are available for Apple silicon Macs and Windows x64.
- Task graphs advance as dependencies finish. Project managers can assign implementation and review to agents that use different models.
- Follow progress, make decisions, and view verification results in Feishu groups. The bot connects outbound and needs no public inbound port.
- Trusted devices in the same account connect with end to end encryption over the LAN or through a relay.

## v0.1.0

- 首个公开预览版，以 Fusa 的名字发布，提供 Apple 芯片 Mac 和 Windows x64 的未签名安装包。

### English

- First public preview, released as Fusa, with unsigned installers for Apple silicon Macs and Windows x64.
