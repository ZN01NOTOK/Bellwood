# 新外观的原件

PR #814 把新外观的规则写进了 `src/shared/ui-target.ts`。这个文件夹是定规则时画的原件：图标、组件、整屏，还有当时的决定。

- 只收已有的，没有补画，也没有改界面。
- 规则以 `ui-target.ts` 为准。原件和规则对不上的地方，单独列在[后面](#原件和规则不一样的地方)。
- 页面里的项目名、电脑名、账号和二维码都是编的，出现的服务商和连接只是例子。
- 文中的“画布”，指这些页面原来所在的私有设计画布。“负责人”，指提要求、拍板的人。“我”，指画这些页面的 Claude。

## 一、每个文件是什么，怎么跑

| 位置 | 是什么 | 怎么看 |
|---|---|---|
| `icons/` | 65 个图标，每个一份 SVG | 直接打开 |
| `states/` | 7 个状态标记。浅色是 `名字.svg`，深色是 `名字.dark.svg`。动画写在文件里，原文另存一份 `motion.css` | 直接打开，Working 和 Loading 会动 |
| `parts/` | 四张图用的页面。`PartsEn.dc.html` 是截图用的英文版，`Parts.dc.html` 是画布上的中文原页 | 双击打开 |
| `screens/` | 198 张整屏，每张一页，共用的样式在 `screens.css` | 双击打开，点按钮会跳到对应的那张 |
| `shots/` | 198 张整屏的图，浅色。`dark/` 是其中 29 张的深色，`focus/` 是键盘焦点框，`earlier/` 是上一稿 | 直接打开 |
| `earlier/` | 上一稿里的 7 页，样子已经作废。留着是因为有些内容最后这版没画，见[上一稿](#上一稿) | 双击打开 |
| `live/` | 样品页：用正式组件摆出 12 个零件的每种情况，能点。还有和原件叠图比对的工具 | 见[样品页](#样品页) |
| `source/canvas/` | 组件、主界面和全部整屏的源码 | 见下一节 |
| `source/c2/` | 设置页的源码 | 见下一节 |
| `source/pictures/` | 把组件页翻成英文、截四张图的脚本 | 见下一节 |

想看深色，把 `screens/` 里那一页 `<body>` 上的 `lt` 改成 `dk`。

`icons/`、`states/`、`screens/`、`shots/` 是从源码导出来的，没有重画。`screens/` 的 198 张在深浅两色下都和画布上的原页逐张比过，看不出差别。

### 样品页

```sh
pnpm exec vite build -c design/ui-target/live/vite.config.ts   # 打成一个文件：design/ui-target/live/dist/index.html
node design/ui-target/live/compare.ts <输出文件夹>             # 和 parts/ 里的原件叠着比，写出每例的对照图和 table.md
```

成品不联网，双击就能开。零件的代码在 `src/web/ui/` 和 `src/web/components/ModelPicker.tsx`，正式界面还没有用它们。

### 从源码重新生成

```sh
cd design/ui-target/source/c2
python3 setdump.py        # 设置页，写到 ../canvas/set.json
python3 gset.py           # 设置页，每页一个文件，写到 project/

cd ../canvas
python3 bparts.py         # 组件页，写到 project/Parts.dc.html
python3 bwin.py           # 能点的主界面，写到 project/
python3 all.py            # 全部整屏，写到 project/All.dc.html

cd ../pictures
python3 en.py             # 英文组件页，写到 ../../parts/PartsEn.dc.html
node shots.cjs            # 四张图，写到当前文件夹
```

要 Python 3.12 或更新的版本，不用装别的包。最后一条要 Node 和 Playwright。我用一份干净的拷贝全部跑过，结果和交出来的一样。源码只改过一处：`pictures/` 里两个脚本的文件路径，原来写的是我机器上的位置。

`source/c2/` 里的 `gen*.py`、`det*.py`、`iparts.py`、`ispec.py`、`iuse.py`、`quiet.py`、`rail.py`、`lab.py`、`gr.py`、`set1.py` 是更早的稿子。最后的设置页还在用里面的小函数和样例数据，所以留着，里面画的样子已经作废。最后的样子看 `nk.py`（零件）、`set9.py`（页面）、`set2.py`（拼成整个窗口）、`set.js`（点了会怎样）。

### 双击打不开的三页

- `source/canvas/project/All.dc.html`：全部整屏
- `source/canvas/project/Window.dc.html`：能点的主界面
- `source/c2/project/Settings.dc.html`：能点的设置

这三页是画布上的原页，要靠画布工具自己的运行文件 `support.js` 才能显示。那个文件不是我写的，里面没有授权说明，所以没放进公开仓库。样子都能在 `screens/` 里看到。点了会怎样，写在 `bwin.py` 后半段的脚本和 `set.js` 里。想点着用，要请负责人在画布上打开。

### 图标

- 文件名用 `src/web/ui/icons.ts` 里的名字。
- 都画在 16 的格子上，线在任何大小都是 1.5px。所以放大用的时候，`stroke-width` 要设成 24 除以显示的大小。源码里是 `kit.py` 第 61 行的 `ic`。
- `CircleAlert` 一个顶 `AlertCircle` 和 `TriangleAlert` 两个。`CalendarClock` 画的是不带钟的日历，意思还是触发器。

有 6 个在 `icons.ts` 里没有对应的名字：

| 文件 | 是什么 | 代替哪个 |
|---|---|---|
| `PanelRight.svg` | 右栏的开关，也用在右栏空着的时候 | 右栏现在用的 `PanelLeftOpen`，它和左栏用的是同一个 |
| `HardDrive.svg` | 设置里的 Resources | `Server` |
| `Hash.svg` | 设置里的 Channels | `MessageSquare`，它现在也表示侧聊 |
| `Eraser.svg` | 清空终端 | `Trash2`，它现在也表示删除 |
| `History.svg` | 过去的记录。只用在 `z-score`，角色还没干过活的那页 | 当时想用它代替任务组动态上的 `Clock` |
| `GitPullRequest.svg` | 合并请求 | 现在没有，是多画的 |

画了、但最后的整屏里一处都没用到的有 21 个：`ChartNetwork`、`CircleAlert`、`CircleX`、`Clock`、`FolderMinus`、`FolderPlus`、`FolderSearch`、`GitPullRequest`、`ImageOff`、`Info`、`PanelLeftOpen`、`Pencil`、`PinFilled`、`Play`、`SlidersHorizontal`、`Smartphone`、`Tablet`、`Trash2`、`Video`、`WifiOff`、`WorkGroupIcon`。

`icons.ts` 里有、我没画过的：`FeishuLogo`、所有 `Device*`、`ArrowDown`、`ArrowLeftRight`、`ChevronsUpDown`、`CirclePlay`、`Globe`、`Laptop`、`MessageCircleQuestionMark`、`Minimize2`、`PencilLine`、`Type`。

### 状态标记

源码在 `kit.py` 第 53 到 60 行，动画在第 15 到 23 行。

| 文件 | 意思 | 代替 `status-glyphs.tsx` 里的 |
|---|---|---|
| `Working` | 在干活。三个点绕着走，一圈 2.4 秒 | `running` |
| `NeedsYou` | 等你。三个蓝点，不动 | `waiting` |
| `Waiting` | 等别的，比如等项目经理看。三个灰点，不动 | `waiting_pm` |
| `Error` | 出错。墨色感叹号 | `failed` |
| `NotDone` | 清单里还没做的一步 | `pending` |
| `Done` | 清单里做完的一步 | `done` |
| `Loading` | 页面或按钮在加载。一趟 0.75 秒 | `BusyIcon` |

系统设成减少动态效果时，`Working` 和 `Loading` 都停住。`flagged`、`skipped`、`cancelled` 在最后这版里没画过。

### 要新建的 12 个零件

都有源码，每个零件的样式就写在它自己的元素上。鼠标经过的底色在 `all.css`。下面的行号都是 `source/canvas/` 里的。

| 零件 | 源码 | 在哪张整屏里看 |
|---|---|---|
| `loader` | `kit.py` 56 `m_load`，动画 17 到 23 | `z-load`、`d-busy`、`i-up` |
| `row` | `kit.py` 74 `row`；分组标题 80 `gh`、`scenes2.py` 4 `grp`、44 `ghl` | `l-std`、`l-menu`、`r-work` |
| `menu` | `kit.py` 126 `mrow`、127 `menu`；命令列表 `scenes.py` 118 `lst` | `l-menu`、`m-worker`、`i-cmd`、`i-at` |
| `chip` | `kit.py` 82 `chip` | `d-new2`、`d-newc`、`d-trig2` |
| `badge` | `kit.py` 79 `num`。组件页上没有 | `l-std`、`s-general` |
| `strip` | `kit.py` 105 `strip` | `e-quota`、`c-perm`、`e-trig` |
| `toast` | `kit.py` 110 `toast`，位置 `scenes.py` 104 `top` | `e-toast`、`e-recon`、`m-toast` |
| `question` | `kit.py` 121 `askt`、120 `opt_` | `c-ask`、`c-ask2`、`c-askr`、`p-ask` |
| `confirm` | `kit.py` 99 `confirm` | `d-archive`、`d-delete`、`d-cbusy`、`e-confirm` |
| `form` | `kit.py` 96 `newdlg`、91 `newbody`、84 `frow`；三个窗口 `bnew.py` 15 到 20 | `d-new` 到 `d-role2`、`e-form`、`e-name` |
| `empty` | `kit.py` 115 `empty`；占着输入框位置的那种 111 `endb` | `z-work`、`e-list`、`r-done`、`e-offline` |
| `modelPicker` | `kit.py` 132 `modelpop`、128 `effort`；换服务商 `scenes.py` 134 `provs`；能点的那版 `bwin.py` 43 `modellive` | `m-model` 到 `m-busy`、`e-model`、`e-quota2` |

### 四张图各是哪一段

| 图 | 组件页里的段落 | `bparts.py` 里的名字 |
|---|---|---|
| `basics` | 字、图标、颜色、状态 | `ty_`、`icons_`、`co`、`st_` |
| `controls` | 按钮、选和填、列表 | `btn`、`ch`、`ls` |
| `message-box` | 输入框、浮出来的 | `bx_`、`fl` |
| `windows` | 弹窗、空的、没读出来、正在读 | `dg`、`em` |

### 整屏和小零件

| 要的 | 画过吗 | 源码 | 看哪几张 |
|---|---|---|---|
| 主界面 | 画过，少数情况没有 | `canvas/scenes.py`、`scenes2.py`；能点的那版 `bwin.py` | `c-*`、`l-*`、`i-*` |
| 设置 | 画过，少数情况没有 | `c2/set9.py`、`nk.py`、`set.js` | `s-*` |
| 项目资料 | 画过一部分 | `canvas/scenes2.py` 74 到 99 行 | `r-info`、`r-trig`、`r-role`、`r-score`、`r-mem`、`r-edit`、`r-env` |
| Router | 画过一部分 | `canvas/scenes.py` 76 到 85 行 | `c-router`、`m-rcap`、`z-clear`、`p-router`、`p-clear` |
| Worker 详情 | 画过，少数情况没有 | `canvas/scenes2.py` 53 到 67 行、88 行 | `r-run`、`r-done`、`r-wait`、`r-ended`、`r-draft`、`r-facts`、`m-worker`、`e-worker` 到 `e-wload` |
| 任务图 | 只画过 5 步的小图 | `canvas/kit.py` 136 到 149 行 | `r-graph`、`c-graph`、`e-graph`；上一稿有一张 10 步的 |
| 手机 | 画过一部分 | `canvas/scenes3.py` | `p-*` |
| 链接 | 没画过 | 没有 | 没有 |
| 文件卡 | 画过 | `canvas/bwin.py` 14 `filec`；输入框里的 `parts2.py` 37 `att` | `c-run`、`c-rich`、`i-files` |
| 图片 | 画过 | `canvas/parts2.py` 40 `pic`；看大图 `scenes2.py` 148 到 155 行 | `c-rich`、`c-askp`、`d-image`、`e-img`、`z-img` |
| 表格 | 画过 | `canvas/scenes.py` 38 `tbl` | `c-rich` |
| 代码块 | 画过 | `canvas/scenes.py` 37 `cb` | `c-rich`、`c-sbox` |
| 键盘焦点框 | 最后这版只有样式，上一稿画过 | `canvas/all.css` 5 行：2px 墨色线，离开 2px | `shots/focus/`，这次把焦点移上去直接截的；上一稿的 `DtForm`、`SpecRow` |

<details>
<summary>198 张的完整清单</summary>

网页是 `screens/名字.html`，图是 `shots/名字.webp`。

**对话，21 张**：`c-fresh` 刚建好、`c-think` 正在想、`c-run` 正在干活、`c-steps` 点开看过程、`c-todo` 有清单、`c-done` 做完了、`c-ask` 等你选、`c-ask2` 一次问两件、`c-askr` 也可以直接写、`c-askd` 选完了、`c-askp` 带图的问题、`c-perm` 要一个权限、`c-sbox` 要跑到沙箱外面、`c-step` 要你去别处做一步、`c-events` 中间插进来的动态、`c-graph` 拆成了几步、`c-chart` 带图表、`c-hover` 鼠标经过一条消息、`c-rich` 代码、表格、文件、`c-side` 在旁边另聊几句、`c-router` Router，等你的都在这

**出错，45 张**：`e-quota` 额度用完、`e-auth` 登录过期、`e-missing` 没有装、`e-start` 启动不了、`e-busy` 对方太忙、`e-net` 没有网、`e-retry` 断了，自己会再连、`e-long` 对话太长、`e-blocked` 账号被拒绝、`e-unknown` 说不清的错，原文在上面、`e-unsent` 消息没发出去、`e-gone` 附件不见了、`e-askx` 选了，但没发出去、`e-up` 文件没传上去、`e-toolong` 写得太长、`e-older` 更早的消息没读出来、`e-chart` 图表画不出来、`e-toast` 小操作没成、`e-recon` 和电脑断开了、`e-quota2` 换一家接着做、`e-offline` 那台电脑离线、`e-daemon` 后台没开、`e-nologin` 这台设备没登录、`e-worker` Worker 停了、`e-setup` Worker 没能开始、`e-gave` Worker 做不下去、`e-wend` 停不下来、`e-wload` Worker 没读出来、`e-list` 右栏没读出来、`e-graph` 任务图里有一步出错、`e-files` 文件夹打不开、`e-doc` 文件不见了、`e-nopv` 不能预览的文件、`e-term` 终端自己关了、`e-termx` 终端打不开、`e-trig` 开关没打开、`e-mem` 没存上、`e-env` 名字重复、`e-left` 左栏没读出来、`e-form` 新建没成、`e-name` 名字太长、`e-confirm` 确认以后没成、`e-model` 模型名字不对、`e-usage` 额度没更新、`e-img` 图片打不开

**空的和加载，20 张**：`z-nopm` 第一次打开、`z-clear` Router 里没事了、`z-work` 没有活、`z-done` 还没做完过、`z-donex` 没搜到、`z-files` 空文件夹、`z-filesx` 没搜到文件、`z-trig` 没有触发器、`z-role` 没有角色、`z-score` 角色还没干过活、`z-mem` 没有记忆、`z-env` 没有环境变量、`z-side` 旁边新开一段、`z-use` 额度还没用过、`z-cmd` 没有这个命令、`z-load` 正在打开对话、`z-left` 正在读左栏、`z-panel` 正在读右栏、`z-doc` 正在读文件、`z-img` 正在读图

**输入，9 张**：`i-empty` 空着、`i-type` 正在写、`i-busy` 干活时也能接着说、`i-queue` 先排着、`i-files` 带图和文件、`i-up` 还在传、`i-cmd` 打 / 出现命令、`i-at` 打 @ 出现文件、`i-drop` 把文件拖进来

**左栏，5 张**：`l-std` 平时、`l-many` 项目很多、`l-menu` 一行的菜单、`l-shut` 都收起来、`l-arch` 归档的

**右栏，21 张**：`r-work` 所有的活、`r-graph` 展开任务图、`r-all` 做完的、`r-run` 一个 Worker、`r-done` 交了报告、`r-facts` Worker 的资料、`r-wait` 等项目经理看、`r-ended` 没报告就结束、`r-draft` 你还有话没发、`r-send` 把旁边聊的交给它、`r-info` 项目资料、`r-trig` 触发器、`r-role` Worker 角色、`r-score` 一个角色、`r-mem` 记忆、`r-edit` 改一份记忆、`r-env` 环境变量、`r-files` 项目里的文件、`r-doc` 看文档、`r-term` 终端、`r-switch` 换文件夹前问一句

**弹窗，15 张**：`d-new` 新建项目、`d-new2` 新建项目，填好了、`d-newc` 换电脑、`d-busy` 正在创建、`d-trig` 新建触发器、`d-trig2` 新建触发器，填好了、`d-role` 新建角色、`d-role2` 新建角色，填好了、`d-session` 重开一段会话、`d-archive` 归档、`d-delete` 删除工作区、`d-graph` 取消任务图、`d-cbusy` 正在执行、`d-discard` 没保存就离开、`d-image` 看图

**菜单，11 张**：`m-model` 选模型、`m-model2` 换过了，才能存、`m-provs` 换一家、`m-custom` 自己填名字、`m-signin` 这家还没登录、`m-busy` 正在干活时换、`m-usage` 额度、`m-rcap` Router 能用什么、`m-worker` Worker 的菜单、`m-side` 旁边聊过的、`m-toast` 成了会说一声

**设置，26 张**：`s-general` General、`s-providers` Providers、`s-installing` 正在安装、`s-installx` 没装上、`s-claude` Claude Code 的账号、`s-codex` 登录 Codex、`s-wait` 等浏览器登录、`s-codex-x` 验证码不对、`s-channels` Channels、`s-scan` 扫码连接、`s-channels0` 还没连过、`s-channelsx` 连接断了、`s-cap` Capabilities、`s-project` 只改一个项目、`s-capx` 没搜到、`s-sync` CLI config sync、`s-sync0` 都同步好了、`s-syncx` 没同步成、`s-resources` Resources、`s-resload` 正在读、`s-resx` 那台电脑连不上、`s-computers` Computers、`s-nologin` Computers，没登录、`s-computersx` 看不到别的电脑、`s-security` Security & Access、`s-qr` 扫码登录

**手机，25 张**：`p-list` 项目、`p-router` Router、`p-chat` 对话、`p-think` 正在想、`p-ask` 等你选、`p-err` 额度用完、`p-unsent` 没发出去、`p-offline` 电脑离线、`p-new` 新建、`p-model` 选模型、`p-work` 所有的活、`p-use` 额度、`p-none` 第一次打开、`p-clear` Router 里没事了、`p-load` 正在打开、`p-fail` 没读出来、`p-nologin` 没登录、`p-set` 设置、`p-channels` Channels、`p-resources` Resources、`p-codex` 登录 Codex、`p-computers` Computers、`p-notify` 通知、`p-notifyx` 系统里关掉了通知、`p-scale` 界面大小

</details>

### 没画过的

对着 #814 合并时的代码查的，说的是最后这版。括号里写了上一稿页面名字的，上一稿画过，可以看内容。

**主界面**

- 窗口变窄、左栏收起来以后的样子
- 左栏底部“有新版本”的按钮；电脑正在连接时那一行
- 打开一个已经归档的项目
- 回到底部的按钮、新消息的分界、长消息的收起和展开、消息的时间
- 回复里的链接。引用（`DtMessage`）
- 输入框里选好的 Worker 模型标签
- 图表放大以后。文件的 ⋯ 菜单（`DtMenu`）。鼠标停在按钮上的名字提示（`DtMenu`）

**提问和批准**

- Recommended 标签（`DtCard`）
- 选了一项，再附一句话（`DtCard`）。最后画的是要么点一项，要么自己打字
- 批准控制电脑时的风险等级和倒计时
- 已经关闭的提问

**设置**

- 更新的过程和失败、About、装服务商的日志、手动填 Lark 的 App ID
- 要自己配模型来源的服务商，Model providers 那一组
- 这些只在能点的原页里有，没有单独的整屏：API key 登录、设备码登录、GitHub 登录、确认新电脑、改电脑名、各种退出和移除的确认、检查更新、同步前的确认、清理中

**项目资料**

- Worktree setup 和 History 两行，以及点进去的页
- 多个文件夹时的列表
- 置顶按钮、Model 里的 Fallback。归档以后的样子（`DtWorker` 里只有一条 Archived 和 Restore）
- 已有的触发器点开以后，和它失败停掉以后
- 记忆里的共享文件和问题提示
- 归档的角色、角色的历史、按版本看的成绩

**Router**

- Router 自己的对话：你说一句，它回一句，再把活转给哪个项目
- 用 @ 选了项目以后的标签、Auto 模型
- 电脑离线时的提问、回复没做完

**Worker 详情**

- 报告自己的页。按 View 打开的是文件预览
- Access 和 Isolation 两行
- 把侧聊交回去之前，看和改总结的那一步（`DtForm`）
- 侧聊结束以后（`DtWorker`）、给侧聊改名（`DtForm`）

**任务图**

- 步骤很多的图（`DtPanel` 有一张 10 步的）和总览
- 点开一步、跳过一步、排队、交付那一行

**手机**

- 项目资料、Worker、任务图、文件、侧聊、终端
- 设置里的 General、Capabilities、Security、Signed-in browsers、Sign in on another device、Vendor sync

### 上一稿

`earlier/` 里是上一稿的 7 页。灰底卡片、红色、大字配灰色小字、Skip 都在里面，后来都被否掉了，所以只看它写了什么，不要照它的样子做。

| 页面 | 有什么是最后这版没有的 |
|---|---|
| `DtCard` | Recommended、附一句话、正在发、发不出去、Router 里写明是谁问的 |
| `DtForm` | 控件在各种情况下的样子，包括键盘焦点；API key 和设备码登录；侧聊改名和总结 |
| `DtMenu` | 文件的 ⋯ 菜单、换服务商重试的菜单、鼠标停一下的黑色提示 |
| `DtMessage` | 引用、列表、记忆和文件夹改动的记录 |
| `DtPanel` | 10 步的任务图 |
| `DtWorker` | 归档、侧聊结束、审查没通过 |
| `SpecRow` | 一行在默认、经过、按下、选中、键盘焦点、名字太长时的样子 |

这 7 页只收了页面，没收生成它们的脚本。再早的画法还留在 `source/c2/` 的几个文件里，也作废了：`det8.py` 有新消息的分界、回到底部、长消息展开，`det11.py` 有装服务商的日志和改名，`det3.py` 有风险等级和倒计时，`det6.py` 有 Worker 的 Access 和 Isolation。

### 没了的

只有一样：生成 `DtPanel` 和 `DtWorker` 时用的那一版零件代码，被后来的改动盖掉了。两页本身都在。

### 原件里的错

照原样留着，没有改。

- 手机底部标签栏上，Router 的蓝色标记写成了“Router”这个词，应该是等你的个数。`scenes3.py` 第 7 行的变量名用重了。
- `z-clear` 里已经没事了，左栏的 Router 还标着 3。
- `z-use` 里还没有用量，左栏底部还写着 62%。
- 手机设置有两种页头：`p-set`、`p-channels`、`p-resources` 是一排可以左右滑的标签，`p-computers`、`p-notify`、`p-scale` 是返回箭头。没定过用哪种。
- 设置页的行和右栏的行，看起来一样，源码是分开写的两份：`c2/set9.py` 的 `Rw` 和 `canvas/parts2.py` 的 `lrow`。`c2/` 里的 `kit.py`、`icons.py`、`bwin.py` 是 `canvas/` 里的拷贝。

### 原件和规则不一样的地方

| 哪里 | 原件 | `ui-target.ts` |
|---|---|---|
| 打 / 或 @ 出来的列表、设置里 ⋯ 的菜单 | 圆角 20 | 菜单 18 |
| 对话里的任务图卡片、“图表画不出来”那一条 | 圆角 20 | 卡片 22 |
| 代码块 | 圆角 18 | 没写 |
| 提问上面并排的图片 | 圆角 14 | 文件 16 |
| 手机从底部升起的弹层 | 圆角 28 | 窗口 24 |
| 设置里的按钮 | 左右 16 | 高 36 的 18，高 32 的 14 |
| 设置里的分组标题 | 高 40 | 32 |
| 代码块和终端的行高 | 24 | 22 |
| 鼠标经过一行、经过图标按钮 | 浅色 `#ececec`，深色 `#313131` | 浅色 `#f0f0f0`，深色 `#2a2a2a` |
| 键盘焦点框 | 主界面离开 2px，能点的设置页画在里面 2px | 没写 |

## 二、同意过什么，否掉过什么

### 负责人同意过的

- 按我推荐的方式做，每个部分单独设计。
- 组件的设计。说的是更早一稿，后来按新要求又改过。
- 图标暂定那一套。后来又统一过一次粗细和大小，重画了沙漏，这之后没有再确认过。
- 左栏标出正在干活的项目，右栏标出正在干活的 Worker，用同一个会动的标记。Worker 只有在干活、等待、出错三种。清单只有做完和没做完。这几条是负责人提的。
- 会动的小圆点。它和加载不用是同一个图形。
- 按钮留着胶囊形。Create 这类主要的按钮用同一个蓝，发送放在右边。开关也用蓝。
- 换模型要按 Save 才生效。
- 最后一次总的评价：整体可以，风格定下来不用再变，做得好的地方不用多改。这是在最后一轮重做出错页之前说的。
- #814 只定规则，不改现在的页面。

### 负责人否掉的

- 状态太多。黄色。
- 任务图里的透明。
- 用量的警告。沙漏的旧画法，还有它会变色。
- 左栏的搜索。
- Loading 这类说明正在加载的字。旧的加载图标。
- 到处是灰框，灰色卡片配蓝色按钮。
- 大字或粗字，旁边、下面紧跟着灰色小字。这是最不能接受的一条。很多小字也不行。
- 红色。乱用的红和蓝。
- 出错只有一行字，叉不掉。出错页用灰底、蓝按钮加灰色小字。
- 解释太多，排得挤，排得散。
- Skip。
- 和别处不是一个风格的选模型。
- 弹窗上的装饰图案。
- 归档弹窗的第一稿，觉得不好看，可能是留白、字体或排版。

### 我自己定的，负责人没有给过意见

- 最后一轮重做的出错、提问、要权限和空的页面，包括 45 张出错的整屏。都放到画布上了，没有收到评论。
- `ui-target.ts` 里的具体数字、深色的颜色、规则的英文、12 个零件的名字和文件位置。#814 提出来之前，负责人只看过一段很短的说明。
- 英文版的四张图。
- 画里的英文文案。很多是我改写的，没有逐条对过产品里现有的说法。
- 有三页的内容和产品不一样，不要照着改功能：
  - `r-facts` Worker 的资料：产品里是 Role、Model、Duration、Branch、Access、Isolation。
  - `m-rcap` Router 的能力：产品里是完整的能力列表，还有 Open in Settings。
  - `p-notify` 手机通知：产品里只有一个开关，第二个是我编的。
- 产品里没有、我加的：
  - 第一次打开直接是输入框，说完要做什么再选文件夹（`z-nopm`、`p-none`）。
  - 消息太长时可以改成附件（`e-toolong`）。

## 三、几件事当时怎么定的

### a. 提问

- **× 是收起还是作废**：没定过。原件里它的名字是 Not now。在能点的主界面里，点了只是收起来，左栏和右栏还标着等你，但没画收起以后怎么再打开。
- **同时有几个时先出哪个**：没定过。只画过一条消息里问两件事：一次显示一个，右上角是 1 / 2 和左右箭头（`c-ask2`）。Router 里是每个项目一张卡，先后也没定过。
- **提问开着时打的字算不算回答**：画的是算。输入框的提示换成 Or type an answer，发出去就变成你自己的一条消息（`c-askr`、`c-askd`）。这条写进了 `target:questions`，负责人没有单独说过行不行。打的是别的话怎么办，没定过。
- **提问太长怎么办**：没定过。源码里没有高度上限，长句会换行，把输入框一直撑高。没画过长的。

### b. 回复正文里的加粗和标题

没定过。画的回复都是普通文字，是因为例子里正好没有，不是定了不要。

`target:one-text-size` 照字面看，会把加粗和大标题都去掉。写那条的时候，没有专门考虑过回复里的加粗和标题。

唯一画了标题的是文件预览（`r-doc`）：和正文一样大，15px，字重 600，上面空 20px。

### c. 左栏的项目，什么情况算出错

没定过。规则里只写了左栏标“出错的项目”，没有写什么算出错。画的时候是这样标的：

- 标感叹号：项目经理自己停下来了。额度用完、登录过期、没有装、启动不了、对方太忙、没有网、对话太长、账号被拒绝、说不清的错。
- 不标：消息没发出去、附件不见了、文件没传上去、写得太长、更早的消息没读出来、图表画不出来。
- Worker 出错时，左栏的项目还是在干活，不标出错。
- 断了、自己会再连的时候，算在干活。
- 选了答案但没发出去，还算等你。
- 电脑离线时，项目不标，电脑那一行写 Offline。

### d. 其他画了、但没写进 `ui-target.ts` 的

都是我画的时候定的，负责人没有单独说过。

**尺寸**

| 哪里 | 数 |
|---|---|
| 主区域 | 离窗口边 8，圆角 18 |
| 对话 | 左右各留 24，顶上 12，输入框下面 20 |
| 自己的消息 | 最宽 78%，上下 9，左右 16 |
| 还没发出去的消息 | 没有底，一圈细线，灰字 |
| 文件卡 | 高 48，最窄 260，并排放时不限 |
| 代码块 | 顶上一条高 44，放文件名和复制 |
| 表格 | 不放进卡片，每格上下 9，表头是灰字，数字靠右 |
| 回复里的图片 | 200 × 128 |
| 输入框里的加号和发送 | 36 |
| 弹出来的宽度 | 菜单 200 到 260，选模型 300，用量 340，Router 能力 280 |
| 用量 | 四周上下 20、左右 24，进度条高 6 |
| 任务图 | 点的半径 6.5，线 1.5，上下两行隔 20 |
| 状态标记 | 点的半径 1.9，画在 16 的格子上 |
| 加载 | 页面中间 28，按钮里 20 |
| 浮条 | 在对话顶部居中，离上边 6 |
| 手机 | 图标按钮 44，标签栏的按钮高 48，左右留 16，下面留 20 |

**怎么用**

- 新建窗口从下面 12px 升上来，220 毫秒。只在能点的主界面里有。
- 干活的时候也能接着发。发出去的先排队，显示成还没发出去的样子（`i-busy`、`i-queue`）。
- “Worked for 3m”“Stopped after 12m”这一行，点了展开过程（`c-steps`、`e-unknown`）。
- 断线时写“Reconnecting in 8s”，前面是三个不动的墨色点（`e-retry`）。
- 鼠标经过自己的消息，左边出现复制。经过回复，下面出现复制和重试（`c-hover`）。
- 拖文件进来，输入框变成 1.5px 的墨色虚线框（`i-drop`）。
- 不能再写的对话，用一条代替输入框：Reported 14:32、Waiting for 项目名、Ended 14:32、电脑离线。
- 归档的项目，行尾写还剩几天（`l-arch`）。
- 换服务商，点选模型小框最上面的名字（`m-provs`）。
- 强度用从小到大的一排圆点表示（`m-model`）。
- 干活时换模型，下面写 Applies after this turn（`m-busy`）。
- 看大图时永远是深色（`d-image`）。
- 小事做成了也用浮条，没有叉（`m-toast`）。多久消失，没定过。
- 手机标签栏只有选中的那一格写字。
