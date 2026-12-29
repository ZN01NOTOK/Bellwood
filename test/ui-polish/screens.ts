// 界面清单（docs/ui-polish-loop-design.md 第 3.1 节）：要截、要评的每一个界面只在这里登记一次。
// 截图命令、评委分批、给用户看的清单都从这一份数据来。
// 不变量：id 全局唯一、以所属区域开头；一个界面在一个视口下出一张图，“一张图”的身份是 `<id>@<视口>`。
import { LOG, COMPOSER, DIALOG, btn, waitCharts, stickBottom, typeInComposer } from "./screen-actions.ts";
import { PHONE_STEPS } from "./phone-steps.ts";
import { JUDGE_MAX_CONCURRENT, type ViewportName } from "./limits.ts";

export const SCREEN_AREAS = [
  "shell",
  "sidebar",
  "chat",
  "composer",
  "rail",
  "worker",
  "router",
  "profile",
  "new-pm",
  "settings",
  "m-settings",
  "quota",
] as const;
export type ScreenArea = (typeof SCREEN_AREAS)[number];

/** 给用户看的区域名。 */
export const AREA_TITLES: Record<ScreenArea, string> = {
  shell: "整页状态",
  sidebar: "左栏",
  chat: "项目经理对话",
  composer: "输入框",
  rail: "右栏",
  worker: "Worker 对话",
  router: "总助",
  profile: "资料页",
  "new-pm": "新建项目经理",
  settings: "设置（电脑）",
  "m-settings": "设置（手机）",
  quota: "额度",
};

export type ScreenState = "normal" | "empty" | "loading" | "error" | "long" | "busy";

/**
 * 种子数据的剧本（seed.ts）：
 * - fresh：刚装好，只有第一次启动自动建的那个项目经理，没有消息；
 * - standard：6 个项目经理、一张带拍板卡的任务图、几个 Worker、总助有待拍板和简报，基准图用它；
 * - stress：超长名字、超长消息、长表格和代码、20 多个项目经理、十几个 Worker、300 条历史；
 * - two-devices：standard 再配一台别的设备（在线、重连中、离线各截）。
 */
export type Scenario = "fresh" | "standard" | "stress" | "two-devices";

export interface ScreenSpec {
  id: string;
  area: ScreenArea;
  /** 给用户看的名字。 */
  title: string;
  viewports: readonly ViewportName[];
  state: ScreenState;
  scenario: Scenario;
  /** 怎么到达：从哪个网址进、点什么、用哪个补丁（patches.ts）。给人看；可执行的步骤在 SCREEN_STEPS。 */
  how: string;
  /** 这一屏要评的局部（浮层、弹窗、卡片）：另外裁一张 2 倍图给评委看细节。不写就只有整屏。 */
  focus?: string;
}

/** 到达一个界面的可执行步骤，由截图命令逐条照做。 */
export type ScreenStep =
  /** 打开网址的 # 部分；`{c.lin}` 这样的占位换成种子里的编号（seed.ts 的 SeedResult.ids）。 */
  | { goto: string }
  | { click: string }
  | { guardedClick: string }
  | { clickIfPresent: string }
  | { hover: string }
  | { focus: string }
  | { type: { into: string; text: string } }
  | { press: string }
  /** Moves the pointer onto the element and holds the button down, for the pressed state on touch screens. */
  | { hold: string }
  | { scroll: { target: string; to: "top" | "bottom" | number } }
  | { scrollIntoView: string }
  | { drag: { files: readonly string[]; over: string; drop?: boolean } }
  /** 套一个命名补丁（patches.ts）：真守护进程撑不住的瞬时状态。 */
  | { patch: string }
  /** 预置这台浏览器的 localStorage（已读时间、界面大小、右栏收起）。 */
  | { storage: Record<string, string> }
  /** 等这个选择器出现才往下走。 */
  | { waitFor: string }
  /** Waits until nothing matching this selector is visible; proves which layout branch rendered. */
  | { hidden: string }
  /**
   * Presses the browser's next-control key (Tab; Alt+Tab in WebKit, whose Tab skips buttons) until this element has focus,
   * and fails unless it shows a visible focus mark.
   */
  | { tabTo: string }
  /** As tabTo, moving backward (Shift+Tab). WebKit's Alt+Tab does not wrap inside a dialog's focus trap. */
  | { tabBackTo: string }
  /** 把浏览器钉住的时间拨到“固定时间 + 这么多毫秒”（界面按时间差判断的状态，比如断线满 30 秒才算离线）；之后要有一次重画才看得到。 */
  | { clock: number }
  /** 局部图裁哪个元素（清单里写了 focus 的界面才用）。 */
  | { crop: string }
  /** 清掉登录 cookie 再刷新（“没登录”那一屏）。 */
  | { signOut: true };

const s = (
  id: string,
  title: string,
  viewports: readonly ViewportName[],
  state: ScreenState,
  scenario: Scenario,
  how: string,
  focus?: string,
): ScreenSpec => {
  const area = SCREEN_AREAS.find((a) => id.startsWith(`${a}.`));
  if (area === undefined) throw new Error(`界面 ${id} 的开头不是已登记的区域`);
  return focus === undefined ? { id, area, title, viewports, state, scenario, how } : { id, area, title, viewports, state, scenario, how, focus };
};

const D = ["desktop"] as const;
const M = ["mobile"] as const;
const DM = ["desktop", "mobile"] as const;
const DNM = ["desktop", "narrow", "mobile"] as const;

/** Settings categories checked at the Compact and XL scales at 960px and 700px (docs/info-style-rollout-design.md scenario 7). */
const WIDTH_CATEGORIES = [
  { id: "general", tab: "General" },
  { id: "providers", tab: "Providers" },
  { id: "capabilities", tab: "Capabilities" },
  { id: "resources", tab: "Resources" },
  { id: "computers", tab: "Computers" },
  { id: "security", tab: "Security & Access" },
] as const;
const WIDTH_DIALOG_CASES = [
  { key: "w960-sm", scale: "sm", viewport: "narrow", label: "Compact at 960px, categories beside" },
  { key: "w960-xl", scale: "xl", viewport: "narrow", label: "XL at 960px, categories beside" },
  { key: "w700-sm", scale: "sm", viewport: "slim", label: "Compact at 700px, categories beside" },
  { key: "w700-xl", scale: "xl", viewport: "slim", label: "XL at 700px, categories beside" },
] as const;
/** Tab order with two computers and a valid name. */
const NEW_PM_KEYBOARD_STOPS = [
  { id: "name", role: "textbox", name: "Name" },
  { id: "persona", role: "textbox", name: "Memory" },
  { id: "device", role: "button", name: "Studio Mac" },
  { id: "folder", role: "button", name: "Main folder" },
  { id: "model", role: "button", name: "Model" },
  { id: "create", role: "button", name: "Create" },
  { id: "close", role: "button", name: "Close" },
] as const;

const WIDTH_SHOTS: readonly ScreenSpec[] = [
  ...WIDTH_DIALOG_CASES.flatMap((c) =>
    WIDTH_CATEGORIES.map((cat) => s(`settings.${c.key}-${cat.id}`, `Settings: ${cat.tab}, ${c.label}`, [c.viewport], "normal", "standard", `localStorage presets ${c.scale}, open ${cat.tab}`, "弹窗")),
  ),
  ...NEW_PM_KEYBOARD_STOPS.map((stop, i) =>
    s(`new-pm.kb-${String(i + 1).padStart(2, "0")}-${stop.id}`, `New PM keyboard: ${stop.name} focused`, D, "normal", "two-devices", `Click +, type a name, focus Name, then Tab to ${stop.name}`, "弹窗"),
  ),
];

export const SCREEN_INVENTORY: readonly ScreenSpec[] = [
  s("shell.loading", "整页加载中", DM, "loading", "standard", "打开首页，补丁 state-pending 让 /api/state 不回"),
  s("shell.signed-out", "没登录", DM, "error", "standard", "不带登录 cookie 打开首页"),
  s("shell.load-error", "连不上守护进程", D, "error", "standard", "补丁 state-500，出现 Try again"),
  s("shell.work-closed", "右栏关闭：对话顶栏保留工作面板开关按钮", D, "normal", "standard", "#/c/1，localStorage 预置右侧面板关闭"),
  s("shell.resize-min", "拖宽下限：左栏与右侧面板宽度低于下限被夹紧", D, "normal", "standard", "#/c/1，localStorage 预置低于下限的宽度"),
  s("shell.resize-max", "拖宽上限：左栏宽度超出上限被夹紧到 25rem", D, "normal", "standard", "#/c/1，localStorage 预置超过上限的宽度（右侧关）"),
  s("sidebar.normal", "左栏：置顶分组、排序、等你和时间混排", D, "normal", "standard", "#/c/1；已读时间预置成只剩一个没看过", "左栏整列"),
  s("sidebar.fresh", "左栏：只有一个刚建的项目经理", D, "empty", "fresh", "点开本机列表"),
  s("sidebar.search", "Search work history: results", D, "normal", "stress", "Open Done and search for 抓取"),
  s("sidebar.search-empty", "Search work history: empty", D, "empty", "stress", "Open Done and search for zzz"),
  s("sidebar.archived", "左栏：已归档分组展开", D, "normal", "standard", "点开 Archived 组，行右边是 Deletes in 7d"),
  s("sidebar.long", "左栏：超长名字、超长预览、20 多个要滚动", DM, "long", "stress", "#/c/1，列表滚到中间，看上下渐隐"),
  s("sidebar.narrow", "左栏：窄窗口保留项目名称", ["narrow"], "normal", "standard", "#/c/1，narrow 视口（桌面窗口最小宽度）", "左栏整列"),
  s("sidebar.devices", "左栏：多台电脑最左栏与离线状态", D, "normal", "two-devices", "#/c/1；最左栏展示多台电脑及状态"),
  s("sidebar.row-hover", "左栏：行悬停显示置顶快捷键", D, "normal", "standard", "鼠标悬停在老马一行上", "悬停行"),
  s("sidebar.switcher", "Projects: phone computer drawer", M, "normal", "two-devices", "Tap Studio Mac in the Projects header", "抽屉"),
  s("sidebar.list-mobile", "手机列表页", M, "normal", "standard", "首页（网址为空）"),
  s("chat.normal", "对话：项目经理与待答问题", DM, "normal", "standard", "#/c/1；手机从列表点进去"),
  s("chat.empty", "对话：空对话", DM, "empty", "fresh", "#/c/1"),
  s("chat.busy", "对话：在忙，状态词流光和停止键", DM, "busy", "standard", "#/c/1，补丁 session-working"),
  s("chat.streaming", "对话：文字流式生成中", D, "busy", "standard", "#/c/1，补丁 session-streaming"),
  s("chat.worked-open", "对话：Worked for 展开操作明细", D, "normal", "standard", "#/c/1，点 Worked for"),
  s("chat.progress-running", "对话：实时进度清单运行中与动作计时", DM, "busy", "standard", "#/c/1，补丁 progress-running"),
  s("chat.progress-two-turns", "Chat: progress in two turns", D, "normal", "standard", "Open both progress cards"),
  s("chat.progress-unfinished", "Chat: unfinished checklist item continues in the next turn", D, "normal", "standard", "Open both progress cards"),
  s("chat.progress-wakeup-waiting", "Chat: system wakeup waits below a running turn", DM, "busy", "standard", "Wait for the live card and system notice"),
  s("chat.progress-wakeup-narrow", "Chat: system wakeup on a narrow screen", ["narrow"], "busy", "standard", "Close the work panel"),
  s("chat.progress-wakeup-idle", "Chat: system wakeup starts a new turn", D, "normal", "standard", "Wait for the new turn"),
  s("chat.progress-wakeup-open", "Chat: work after a system wakeup", D, "normal", "standard", "Expand Worked for"),
  s("chat.progress-done", "对话：带清单的回合完成后收起为 Worked for", D, "normal", "standard", "#/c/1，补丁 progress-done"),
  s("chat.progress-open", "对话：完成后展开清单在 Worked for 下方", DM, "normal", "standard", "#/c/1，补丁 progress-done，点 Worked for"),
  s("chat.progress-step-open", "对话：展开单步进度查看该步过程", DM, "normal", "standard", "#/c/1，补丁 progress-done，点 Worked for 再点第 2 步"),
  s("chat.progress-hover", "对话：清单步骤行悬停与聚焦态", D, "normal", "standard", "#/c/1，补丁 progress-done，点 Worked for，聚焦第 1 步并悬停第 2 步"),
  s("chat.markdown", "对话：Markdown 全套（标题、列表、表格、引用、代码块、链接）", DM, "long", "stress", "#/c/2，滚到那条长回复"),
  s("chat.charts", "对话：mermaid 和 vega-lite 图表块", D, "normal", "stress", "#/c/2，滚到图表那条"),
  s("chat.chart-source", "Chat: chart source", D, "normal", "stress", "Show the chart source", "Chart and source"),
  s("chat.thread-cards", "Chat: Worker status rows", D, "normal", "standard", "#/c/1，滚到汇报那几条"),
  s("chat.thread-cards-dark", "Chat: Worker status rows in dark mode", D, "normal", "standard", "#/c/1，localStorage 预置 carbon，滚到汇报那几条"),
  s("chat.ask-answered", "对话：提问卡已回答、已关闭", DM, "normal", "standard", "#/c/3，一张选了选项加备注，一张 Closed"),
  s("chat.decision-files", "对话：拍板卡完整正文、文件与截图嵌在相关文字旁、醒目回复框", DM, "normal", "standard", "#/c/6，柚子的带文件与截图拍板卡"),
  s("chat.user-blocker", "对话：要你动手的提醒卡", D, "normal", "standard", "#/c/4，步骤指定的厂商没登录"),
  s("chat.system-lines", "对话：系统行（换新会话分隔线、触发器、改性格设定带撤销）", D, "normal", "standard", "#/c/3，滚到系统行那段"),
  s("chat.failed", "对话：没发出去的红色感叹号、处理失败重试", DM, "error", "standard", "#/c/5，一条发送失败、一条处理失败"),
  s("chat.attachments", "对话：上传的文件、内联图片、文件已过期", D, "normal", "standard", "#/c/5，滚到带附件那几条"),
  s("chat.file-preview", "Chat file preview", D, "normal", "standard", "Open the attached CSV", "Work panel"),
  s("chat.image-lightbox", "Chat image floating fitted on the lightbox scrim", ["desktop", "narrow", "floor"], "normal", "standard", "Open the attached dashboard.png"),
  s("chat.image-lightbox-zoomed", "Chat image lightbox at 100% after zooming in", D, "normal", "standard", "Open dashboard.png, then 100%"),
  s("chat.image-lightbox-xl", "Chat image lightbox at the XL interface scale", ["desktop", "floorXl"], "normal", "standard", "localStorage presets XL, open dashboard.png"),
  s("chat.scrolled", "对话：往上翻后出现回到底部", D, "normal", "stress", "#/c/2，滚到顶"),
  s("chat.notices", "对话：提示条（重连中、健康问题）", DM, "error", "standard", "#/c/1，补丁 ws-reconnecting、health-driver"),
  s("chat.device-offline", "对话：别的设备离线，输入框不可用", D, "error", "two-devices", "Open Tokyo Mini with device-offline"),
  s("chat.archived", "对话：已归档，底部是归档状态条", D, "normal", "standard", "打开已归档的那个项目经理"),
  s("chat.scale-compact", "对话：界面大小 Compact", D, "normal", "standard", "#/c/1，localStorage 预置 agent-hub.uiScale"),
  s("chat.scale-xl", "对话：界面大小 XL", D, "normal", "standard", "#/c/1，localStorage 预置 agent-hub.uiScale，右侧面板关闭"),
  s("composer.focus", "输入框：聚焦框", D, "normal", "standard", "#/c/1，点进输入框", "输入框"),
  s("composer.pm-model", "Composer: project model controls", ["desktop", "narrow"], "normal", "standard", "Open the project model picker", "Popover"),
  s("composer.multiline", "输入框：多行、待发文件、Worker 模型标签", DM, "normal", "standard", "输入三行字，加一个文件，选好 /hub:worker", "输入框"),
  s("composer.menu-commands", "输入框：“/” 命令列表", DM, "normal", "standard", "输入 /", "弹出列表"),
  s("composer.menu-files", "输入框：“@” 文件列表", D, "normal", "standard", "输入 @src", "弹出列表"),
  s("composer.menu-worker", "输入框：/hub:worker 选厂商，含没登录的", D, "normal", "standard", "输入 /hub:worker 加空格，补丁 vendors-mixed", "弹出列表"),
  s("composer.menu-empty", "输入框：没有匹配的命令", D, "empty", "standard", "输入 /zzz", "弹出列表"),
  s("composer.blocked", "Composer with a failed send", D, "error", "standard", "Send with the send-rejected patch", "Composer and inline error"),
  s("composer.drop", "输入框：拖文件进来的虚线框", D, "normal", "standard", "把文件拖到对话区上方", "输入框"),
  s("rail.task-graph", "Work: completed task graph steps", D, "normal", "stress", "Open the completed release graph", "右栏整列"),
  s("rail.graph-hover", "Work: hover a completed task graph", D, "normal", "stress", "Hover the release in Done", "右栏整列"),
  s("rail.multi-graph", "Work: graphs and Workers by date", D, "long", "stress", "Open Done", "右栏整列"),
  s("rail.workers", "右栏 Work：独立 Workers 列表（运行中）", D, "busy", "stress", "#/c/3，补丁 workers-busy", "右栏整列"),
  s("rail.empty", "右栏 Work：空态", D, "empty", "fresh", "#/c/1 打开工作面板", "右栏整列"),
  s("rail.completed", "Work: history scrolled to the oldest release", D, "long", "stress", "Scroll to the bottom of Done", "右栏整列"),
  s("rail.overview", "Work panel: needs you, in progress, and recent in one list", ["desktop", "floor"], "normal", "stress", "#/c/1"),
  s("rail.overview-dark", "Work in dark mode", D, "normal", "stress", "Open Work"),
  s("rail.overview-xl", "Work panel at the XL interface scale in the smallest window", ["floorXl"], "normal", "stress", "#/c/1, localStorage presets agent-hub.uiScale"),
  s("rail.blocker", "右栏 Work：要你动手的步骤是一行，提醒卡在对话里 Checking…", D, "busy", "standard", "#/c/4；再套补丁 blocker-checking 截第二态", "右栏整列"),
  s("rail.long", "右栏 Work：超长标题与十几个 Worker", D, "long", "stress", "#/c/3", "右栏整列"),
  s("rail.delivery", "Work: Worker flagged for PM", D, "normal", "stress", "Open Work", "右栏整列"),
  s("rail.page-mobile", "手机整页工作面板（Active/Completed/Info 页签）", M, "normal", "standard", "聊天页点右上角工作面板按钮", "工作面板"),
  s("worker.normal", "Worker 详情：右侧面板（电脑）与全屏页（手机）", DM, "normal", "standard", "#/w/<第一个 Worker>"),
  s("worker.busy", "Worker 详情：在忙", D, "busy", "standard", "同上，补丁 session-working"),
  s("worker.menu", "Worker 详情：⋯ 菜单展开", D, "normal", "standard", "打开 Worker 后点顶栏 ⋯", "菜单浮层"),
  s("worker.report", "Worker report opening", ["desktop", "narrow"], "normal", "standard", "Open the Worker report"),
  s("worker.report-details", "Worker report body", ["desktop", "narrow"], "normal", "standard", "Open the Worker report"),
  s("worker.report-xl", "Worker report opening at XL", ["desktop", "narrow"], "normal", "standard", "Open the Worker report"),
  s("worker.report-details-xl", "Worker report body at XL", ["desktop", "narrow"], "normal", "standard", "Open the Worker report"),
  s("worker.ended", "Worker 详情：已收工", D, "normal", "standard", "从 Completed 或线程卡点进去"),
  s("router.normal", "Router: pending decisions and messages", DNM, "normal", "standard", "#/router；手机从底栏点进去"),
  s("router.decision-files", "总助：带文件与截图的拍板卡展开", D, "normal", "standard", "#/router，点开柚子的带文件拍板卡"),
  s("router.empty", "总助：All clear", DM, "empty", "fresh", "#/router"),
  s("router.tray-many", "Router: multiple pending questions", DM, "long", "stress", "#/router"),
  s("router.timeline", "总助：指令回合、去向行、连着几条简报、New 分隔线", D, "normal", "stress", "#/router，滚到时间流"),
  s("router.working", "Router: working", D, "busy", "standard", "#/router，补丁 router-working"),
  s("router.failed", "Router: retry a failed command", D, "error", "standard", "#/router，补丁 router-failed"),
  s("router.offline-card", "总助：待拍板卡所属设备离线", D, "error", "two-devices", "#/router，补丁 device-offline"),
  s("router.model-picker", "总助：模型面板，选着 Auto", D, "normal", "standard", "点顶栏右边的模型入口，补丁 vendors-mixed", "浮层"),
  s("router.model-picker-vendor", "Router: model and effort for the selected provider", D, "normal", "standard", "Select Antigravity with router-vendor-agy", "浮层"),
  s("router.model-picker-hover", "Router: hovered provider row in the model picker", D, "normal", "standard", "Open the model picker, hover Claude Code", "浮层"),
  s("router.model-picker-long", "总助：模型面板，超长模型名", D, "long", "standard", "同上，补丁 models-long-names", "浮层"),
  s("router.model-drawer-mobile", "总助：手机模型抽屉", M, "normal", "standard", "手机上点模型入口", "抽屉"),
  s("profile.normal", "项目经理资料页", DM, "normal", "standard", "#/pm/1"),
  s("profile.capabilities", "Info 子页：Capabilities 钻取页", DM, "normal", "standard", "#/pm/1 点 Capabilities"),
  s("profile.triggers", "Profile: active and ended triggers", D, "normal", "standard", "Open Triggers"),
  s("profile.trigger-form", "Info 子页：新建触发器表单和校验错误", D, "error", "standard", "Open New trigger and enter a long name", "触发器子页"),
  s("profile.memory-open", "Info 子页：记忆与记忆文件钻取子页与编辑态", D, "normal", "stress", "补丁 memory-files，点开 Memory，点一个文件的编辑", "记忆文件子页"),
  s("profile.history", "Info 子页：修改记录钻取子页", D, "normal", "standard", "点开 History", "修改记录子页"),
  s("profile.folders", "Profile: project folder", D, "normal", "standard", "Open Folder"),
  s("profile.history-hover", "Info sub-page: hovered Undo text action in History", D, "normal", "standard", "Open History, hover Undo", "修改记录子页"),
  s("profile.history-empty", "Info 子页：修改记录是空的", D, "empty", "fresh", "#/pm/1，点开 History", "修改记录子页"),
  s("profile.new-session-confirm", "Info 页：开新会话的确认弹窗", D, "normal", "standard", "点 New session", "确认弹窗"),
  s("profile.archive-confirm", "Info 页：归档的确认弹窗", D, "normal", "standard", "点 Archive", "确认弹窗"),
  s("profile.archived", "Info 页：已归档", D, "normal", "standard", "打开已归档项目经理的 Info 页"),
  s("profile.vendor-unavailable", "Info 子页：Model 页里现在选的厂商没登录", D, "error", "standard", "老马的 Info 点进 Model（用 DeepSeek），补丁 vendors-mixed"),
  s("profile.long", "Info 页：超长名字与超长文件夹", D, "long", "stress", "#/pm/1"),
  s("new-pm.default", "新建项目经理：默认", DM, "normal", "standard", "点左栏的加号", "弹窗"),
  s("new-pm.more", "New PM: folder picker", D, "normal", "standard", "Open Main folder", "弹窗"),
  s("new-pm.select-open", "新建项目经理：自建下拉菜单展开（电脑与手机）", DM, "normal", "standard", "Open the model list", "展开的下拉列表"),
  s("new-pm.invalid", "新建项目经理：名字超长", D, "error", "standard", "名字填 41 个字；一行只报一个原因，重名另算", "弹窗"),
  s("new-pm.devices", "New PM: computer chip with multiple devices", D, "normal", "two-devices", "点加号", "弹窗"),
  s("new-pm.device-open", "New PM: device dropdown open", D, "normal", "two-devices", "Click +, open the Device dropdown", "展开的下拉列表"),
  s("new-pm.more-hover", "New PM: folder chip on hover", D, "normal", "standard", "Hover Main folder", "弹窗"),
  s("settings.general", "设置：通用（界面大小、通知）", D, "normal", "standard", "点最左栏底部齿轮，General", "弹窗"),
  s("settings.providers", "设置：厂商，各家状态混排", D, "normal", "standard", "Providers，补丁 vendors-mixed", "弹窗"),
  s("settings.providers-account", "设置：厂商账号详情分栏（纯 Info 行与行内操作）", ["desktop", "narrow"], "normal", "standard", "Providers 点已登录厂商，补丁 vendors-mixed", "弹窗"),
  s("settings.providers-multi", "设置：多模型目标厂商账号详情（Pi）", D, "normal", "standard", "Providers 点 Pi，补丁 vendors-mixed", "弹窗"),
  s("settings.providers-signout", "设置：厂商账号行内登出确认态", D, "normal", "standard", "Providers 点已登录厂商后点 Sign out，补丁 vendors-mixed", "弹窗"),
  s("settings.providers-busy", "Settings: provider install in progress", D, "busy", "standard", "Use provider-installing", "弹窗"),
  s("settings.providers-sign-in", "设置：厂商登录分栏（选方式、贴授权码）", ["desktop", "narrow"], "normal", "standard", "点 Sign in…，补丁 provider-login-code", "弹窗"),
  s("settings.providers-claude-remote", "Settings: initial remote Claude Code sign-in", ["desktop", "narrow"], "normal", "two-devices", "Select Tokyo Mini in Providers and open Claude Code sign-in", "弹窗"),
  s("settings.providers-error", "设置：厂商安装或登录失败", D, "error", "standard", "补丁 provider-failed", "弹窗"),
  s("settings.sync-preview", "Settings: CLI config sync preview", ["desktop", "narrow"], "long", "standard", "Open CLI config sync in Capabilities", "弹窗"),
  s("settings.providers-account-xl", "Settings: provider account detail at the XL interface scale", ["desktop", "narrow"], "normal", "standard", "localStorage presets XL, patch vendors-mixed, open Claude Code", "弹窗"),
  s("settings.providers-sign-in-xl", "Settings: provider sign-in detail at the XL interface scale", ["desktop", "narrow"], "normal", "standard", "localStorage presets XL, patch provider-login-code, Sign in to DeepSeek", "弹窗"),
  s("settings.capabilities", "设置：能力权限页", D, "normal", "standard", "Capabilities", "弹窗"),
  s("settings.resources", "设置：资源与存储页（含待确认、概览与明细）", D, "normal", "standard", "Resources，补丁 resources-attention", "弹窗"),
  s("settings.capabilities-expanded", "Settings: Capabilities with a unit expanded into its own rows", D, "normal", "standard", "Capabilities, expand the first unit", "弹窗"),
  s("settings.resources-scrolled", "Settings: Resources scrolled to the end under the pinned header", D, "long", "standard", "Resources, patch resources-attention, scroll the page to the bottom", "弹窗"),
  s("settings.computers", "设置：电脑，只有本机", D, "empty", "standard", "Computers", "弹窗"),
  s("settings.computers-multi", "设置：账号已登录，两台电脑与核对请求", D, "normal", "two-devices", "Computers，补丁 account-approvals", "弹窗"),
  s("settings.computers-remove", "Settings: remove computer confirmation", D, "normal", "two-devices", "点一台的移除", "确认弹窗"),
  s("settings.security", "Settings: security and browser sessions", D, "normal", "standard", "Security & Access", "弹窗"),
  s("settings.security-open", "Settings: signed-in browser menu", D, "normal", "standard", "Open More for a signed-in browser", "弹窗"),
  s("settings.long", "设置：自定义超长中继网址不把右栏撑出弹窗", D, "long", "standard", "Computers，点 Use my own relay，输入长网址", "弹窗"),
  s("settings.tabs-top", "Settings: slim window", ["slim"], "normal", "standard", "窄窗口打开设置", "弹窗"),
  s("settings.nav-hover", "Settings: hovered category row", D, "normal", "standard", "Open Settings, hover Providers", "弹窗"),
  s("settings.button-hover", "Settings: Close button on hover", D, "normal", "standard", "Hover Close", "弹窗"),
  s("settings.group-hover", "Settings: hovered browser actions", D, "normal", "standard", "Hover More for a signed-in browser", "弹窗"),
  s("settings.scale-menu-open", "Settings: Interface scale selection", D, "normal", "standard", "General, open the Interface scale value menu", "弹窗"),
  s("settings.row-hover", "Settings: hovered provider row", D, "normal", "standard", "Providers, hover a row that opens sign-in", "弹窗"),
  s("settings.capabilities-tab-hover", "Settings: hovered Capabilities scope option", D, "normal", "standard", "Capabilities, hover Router", "弹窗"),
  s("settings.resources-expanded", "Settings: storage breakdown", D, "normal", "standard", "Scroll to Storage", "弹窗"),
  s("settings.focus", "Settings: keyboard focus on a row control", D, "normal", "standard", "General, Tab from Interface scale to Theme", "弹窗"),
  s("settings.scale-compact", "Settings: General at the Compact interface scale", D, "normal", "standard", "localStorage presets agent-hub.uiScale, open General", "弹窗"),
  s("settings.scale-xl", "Settings: General at the XL interface scale", D, "normal", "standard", "localStorage presets agent-hub.uiScale, open General", "弹窗"),
  s("settings.resources-delete", "Settings: delete confirmation for a worktree", D, "normal", "standard", "Open a resource from Needs review", "确认弹窗"),
  s("m-settings.home", "手机设置：一级主页（顶部含额度概览）", M, "normal", "standard", "#/settings"),
  s("m-settings.scale", "手机设置：界面大小", M, "normal", "standard", "#/settings/scale"),
  s("m-settings.notifications", "手机设置：通知", M, "normal", "standard", "#/settings/notifications"),
  s("m-settings.providers", "手机设置：厂商", M, "normal", "standard", "#/settings/providers，补丁 vendors-mixed"),
  s("m-settings.providers-account", "手机设置：厂商账号钻取详情", M, "normal", "standard", "#/settings/providers 点 Claude Code，补丁 vendors-mixed"),
  s("m-settings.vendor-sync", "手机设置：跨厂商同步", M, "long", "standard", "#/settings/vendor-sync，补丁 vendor-sync-preview"),
  s("m-settings.capabilities", "手机设置：能力权限", M, "normal", "standard", "#/settings/capabilities"),
  s("m-settings.capabilities-long-xl", "Phone settings: Capabilities for a long-named project at XL", M, "long", "stress", "localStorage presets XL, Capabilities, Project tab, pick the long-named project"),
  s("m-settings.row-press", "Phone settings: a row held down", M, "normal", "standard", "#/settings, press and hold Notifications"),
  s("m-settings.resources", "手机设置：资源与存储", M, "normal", "standard", "#/settings/resources，补丁 resources-attention"),
  s("m-settings.computers", "手机设置：电脑", M, "normal", "two-devices", "#/settings/computers"),
  s("m-settings.sign-in", "手机设置：在其他设备上登录", M, "normal", "standard", "#/settings/sign-in"),
  s("m-settings.browsers", "手机设置：已登录的浏览器", M, "normal", "standard", "#/settings/browsers，补丁 browsers-multi"),
  s("m-settings.drawer-confirm", "手机设置：危险操作的确认抽屉", M, "normal", "standard", "浏览器页点 Sign out all browsers…", "抽屉"),
  s("m-settings.drawer-form", "手机设置：短表单抽屉（改名）", M, "normal", "two-devices", "电脑页点改名", "抽屉"),
  s("quota.normal", "额度浮层：只列当前登录账号的那一家，两个窗口", D, "normal", "standard", "点最左栏额度沙漏，补丁 quota-normal", "浮层"),
  s("quota.max", "额度浮层：用满、偏高、Antigravity 两个模型族", D, "long", "standard", "同上，补丁 quota-max", "浮层"),
  s("quota.short-window", "额度浮层：窗口矮时在浮层里滚动", ["slim"], "long", "standard", "同上，补丁 quota-max", "浮层"),
  s("quota.rail", "额度浮层：在窄屏打开", ["narrow"], "normal", "standard", "点最左栏额度沙漏，补丁 quota-normal", "浮层"),
  ...WIDTH_SHOTS,
];

const LIST = 'role=navigation[name="Projects"]';
const PM_LIST = 'role=region[name="Project managers"]';
const RAIL = 'role=region[name="Work"]';
const ROUTER_LOG = 'role=region[name="Router"] >> role=log[name="Messages"]';
const POPOVER = "[data-radix-popper-content-wrapper]";
const TOP_DIALOG = "role=alertdialog";
const MENU = "role=listbox";
const ensureList: ScreenStep[] = [
  { waitFor: 'nav[aria-label="Projects"], button[aria-label="Open projects"]' },
  { clickIfPresent: btn("Open projects") },
  { waitFor: LIST },
];
const pmRow = (name: string) => `${LIST} >> button:has(.t-row-name:text-is("${name}"))`;
const openPm = (name: string): ScreenStep[] => [...ensureList, { click: pmRow(name) }, { waitFor: `section[data-place="chat"][aria-label="${name}"] >> ${LOG}` }];
const openRouter: ScreenStep[] = [...ensureList, { click: `${LIST} >> role=button[name=/^Router/]` }, { waitFor: ROUTER_LOG }];
const profileScope = (name: string) => `role=dialog[name="${name}"]`;
const projectAction = (name: string) => `role=menu[name="Project"] >> role=menuitem[name^="${name}"]`;
const openProfile = (name: string): ScreenStep[] => [...openPm(name), { click: btn(name, 'section[data-place="chat"] >> role=heading') }, { waitFor: profileScope(name) }];
const SETTINGS_NAV = 'role=navigation[name="Settings sections"]';
const openSettings = (tab: string): ScreenStep[] => [...ensureList, { click: btn("Settings", LIST) }, { click: `${SETTINGS_NAV} >> role=button[name^="${tab}"]` }, { waitFor: `${DIALOG} >> role=region[name="${tab}"]` }];
/** 手机设置：底部 TabBar 点 Settings，再点一行。 */
const openMobileSettings = (row?: string): ScreenStep[] => [{ click: btn("Settings") }, { waitFor: 'role=heading[name="Settings"]' }, ...(row === undefined ? [] : [{ click: btn(row, "role=main") }])];
const openQuota = (patch: string): ScreenStep[] => [{ patch }, ...ensureList, { click: `role=button[name=/usage/i]` }, { crop: 'role=dialog[name="Usage"]' }];
/** 断线满 30 秒（src/web/devices.ts 的 OFFLINE_AFTER_MS）才从“重连中”变“离线”：截图的时间是钉住的，要拨过去。 */
const PAST_OFFLINE: ScreenStep = { clock: 31_000 };
const storage = (items: Record<string, string>): ScreenStep => ({ storage: items });
const SIDE = 'section[data-place="side"]';
const openDone: ScreenStep[] = [...openPm("阿青"), { click: btn("Done", RAIL) }, { waitFor: 'role=textbox[name="Search work history"]' }];
const historySearch = (text: string): ScreenStep => ({ type: { into: 'role=textbox[name="Search work history"]', text } });
const doneGraph = 'role=button[name*="上周的发布"]';

/**
 * 每个界面的到达步骤。清单里的每个 id 都要有一条。
 * 手机外壳的界面从列表点进去，不直接改网址（直接改网址其实也到得了，统一点进去更像真人用法）。
 */
export const SCREEN_STEPS: Readonly<Partial<Record<string, readonly ScreenStep[]>>> = {
  "rail.page-mobile": PHONE_STEPS["rail.page-mobile"]!,
  "router.model-drawer-mobile": PHONE_STEPS["router.model-drawer-mobile"]!,
  "shell.loading": [{ patch: "state-pending" }, { waitFor: 'role=img[name="Loading"]' }],
  "shell.signed-out": [{ signOut: true }],
  "shell.load-error": [{ patch: "state-500" }, { waitFor: btn("Try again") }],
  "shell.work-closed": [storage({ "agent-hub.rightRail": "closed" }), ...openPm("小林"), { waitFor: btn("Show side panel") }, { hidden: RAIL }],
  "shell.resize-min": [storage({ "agent-hub.paneWidths": '{"list":5,"panel":5}' }), ...openPm("小林")],
  "shell.resize-max": [storage({ "agent-hub.rightRail": "closed", "agent-hub.paneWidths": '{"list":99,"panel":99}' }), ...openPm("小林")],
  "sidebar.normal": [...openPm("小林"), { crop: LIST }],
  "sidebar.fresh": ensureList,
  "sidebar.search": [...openDone, historySearch("抓取"), { waitFor: 'role=region[name="Workers"] >> role=button[name*="抓取"]' }],
  "sidebar.search-empty": [...openDone, historySearch("zzz"), { waitFor: "text=No matches" }],
  "sidebar.archived": [...ensureList, { click: `${LIST} >> role=button[name=/^Archived/]` }, { waitFor: `${LIST} >> text=旧博客` }],
  "sidebar.long": [...ensureList, { scroll: { target: `${LIST} >> div:has(> section)`, to: 600 } }],
  "sidebar.narrow": [...openPm("小林"), { crop: LIST }],
  "sidebar.devices": [...openPm("小林"), { waitFor: `${LIST} >> role=button[name=/^Tokyo Mini/]` }],
  "sidebar.row-hover": [...openPm("小林"), { hover: `${LIST} >> li:has(.t-row-name:text-is("老马"))` }, { crop: `${LIST} >> li:has(.t-row-name:text-is("老马"))` }],
  "sidebar.switcher": [
    { waitFor: 'role=button[name="Switch computer (Studio Mac)"]' },
    { click: 'role=button[name="Switch computer (Studio Mac)"]' },
    { waitFor: 'role=list[name="Linked computers"]' },
    { crop: '[data-slot="drawer-content"]:has([aria-label="Linked computers"])' },
  ],
  "sidebar.list-mobile": [{ waitFor: PM_LIST }],
  "chat.normal": openPm("小林"),
  "composer.pm-model": [{ patch: "vendors-mixed" }, ...openPm("小林"), { click: 'role=button[name^="Model:"]' }, { waitFor: 'role=menuitem[name^="Provider:"]' }, { crop: POPOVER }],
  "chat.empty": openPm("项目经理"),
  "chat.busy": [{ patch: "session-working" }, ...openPm("小林"), { waitFor: btn("Stop") }],
  "chat.streaming": [{ patch: "session-streaming" }, ...openPm("小林"), { waitFor: "text=所以后面几次" }],
  "chat.worked-open": [...openPm("小林"), { click: btn("Worked for", LOG) }],
  "chat.progress-running": [{ patch: "progress-running" }, ...openPm("小林"), { waitFor: `${LOG} >> text=查看 4b1fb2e2` }, stickBottom],
  "chat.progress-two-turns": [{ patch: "progress-two-turns" }, ...openPm("小林"), { click: `${LOG} >> role=button[name=/Worked for/] >> nth=-2` }, { click: `${LOG} >> role=button[name=/Worked for/] >> nth=-1` }, stickBottom],
  "chat.progress-unfinished": [{ patch: "progress-unfinished" }, ...openPm("小林"), { click: `${LOG} >> role=button[name=/Worked for/] >> nth=-2` }, { click: `${LOG} >> role=button[name=/Worked for/] >> nth=-1` }, stickBottom],
  "chat.progress-wakeup-waiting": [{ patch: "progress-wakeup-waiting" }, ...openPm("小林"), { waitFor: `${LOG} >> text=看看 Worker 都做到哪了` }, stickBottom],
  "chat.progress-wakeup-narrow": [{ patch: "progress-wakeup-waiting" }, ...openPm("小林"), { clickIfPresent: 'role=button[name="Hide side panel"]' }, { waitFor: `${LOG} >> text=看看 Worker 都做到哪了` }, stickBottom],
  "chat.progress-wakeup-idle": [{ patch: "progress-wakeup-idle" }, ...openPm("小林"), { waitFor: `${LOG} >> text=已开始复核交付记录` }, stickBottom],
  "chat.progress-wakeup-open": [{ patch: "progress-wakeup-idle" }, ...openPm("小林"), { click: btn("Worked for", LOG) }, { waitFor: "text=delivery.md" }, stickBottom],
  "chat.progress-done": [{ patch: "progress-done" }, ...openPm("小林"), { waitFor: `${LOG} >> text=已核对完 4b1fb2e2` }, stickBottom],
  "chat.progress-open": [{ patch: "progress-done" }, ...openPm("小林"), stickBottom, { click: `${LOG} >> role=button[name=/Worked for/] >> nth=-1` }, { waitFor: `${LOG} >> text=查看 4b1fb2e2` }, stickBottom],
  "chat.progress-step-open": [
    { patch: "progress-done" },
    ...openPm("小林"),
    stickBottom,
    { click: `${LOG} >> role=button[name=/Worked for/] >> nth=-1` },
    { click: `${LOG} >> role=button[name*="查看 4b1fb2e2"]` },
    { waitFor: `${LOG} >> text=gh pr list` },
    stickBottom,
  ],
  "chat.progress-hover": [
    { patch: "progress-done" },
    ...openPm("小林"),
    stickBottom,
    { click: `${LOG} >> role=button[name=/Worked for/] >> nth=-1` },
    { waitFor: `${LOG} >> text=查看 4b1fb2e2` },
    { hover: `${LOG} >> role=button[name*="查看 4b1fb2e2"]` },
    { focus: `${LOG} >> role=button[name*="查看 4b1fb2e2"]` },
    { press: "Shift+Tab" },
    stickBottom,
  ],
  "chat.markdown": [...openPm("文档整理"), { scrollIntoView: "text=1.5 发布说明" }, { waitFor: "text=这一版主要改了" }],
  "chat.charts": [...openPm("文档整理"), ...waitCharts, stickBottom],
  "chat.chart-source": [...openPm("文档整理"), ...waitCharts, { click: btn("View source", LOG) }, { waitFor: "figure.t-chart + * pre" }, { crop: "div:has(> figure.t-chart + *)" }],
  "chat.thread-cards": [...openPm("小林"), { waitFor: 'role=log >> role=button[name*="排查只读 Worker 超时"]' }],
  "chat.thread-cards-dark": [storage({ "agent-hub.uiTheme": "dark" }), ...openPm("小林"), { waitFor: 'role=log >> role=button[name*="排查只读 Worker 超时"]' }],
  "chat.ask-answered": openPm("阿青"),
  "chat.decision-files": [...openPm("柚子"), { guardedClick: btn("Next question") }, { waitFor: 'role=group[name="Question"] >> text=证书续期要不要改成自动' }, { waitFor: btn("checklist.md", LOG) }],
  "chat.user-blocker": [...openPm("小周"), { waitFor: "text=Antigravity 没登录" }],
  "chat.system-lines": [...openPm("阿青"), { waitFor: "text=Handed off to a new session" }],
  "chat.failed": [...openPm("Momo"), { waitFor: "text=Translate the weekly draft into Japanese" }, { waitFor: "text=Post the summary to the team channel" }],
  "chat.attachments": [...openPm("Momo"), { waitFor: btn("dashboard.png", LOG) }],
  "chat.image-lightbox": [...openPm("Momo"), { click: `${LOG} >> button:has(img[alt="dashboard.png"])` }, { waitFor: "[data-image-stage] img:visible" }],
  "chat.image-lightbox-zoomed": [...openPm("Momo"), { click: `${LOG} >> button:has(img[alt="dashboard.png"])` }, { waitFor: "[data-image-stage] img:visible" }, { click: 'role=button[name="Actual size"]' }],
  "chat.image-lightbox-xl": [storage({ "agent-hub.uiScale": "xl" }), ...openPm("Momo"), { click: `${LOG} >> button:has(img[alt="dashboard.png"])` }, { waitFor: "[data-image-stage] img:visible" }],
  "chat.file-preview": [...openPm("Momo"), { click: `${LOG} >> text=metrics-2026-46.csv` }, { waitFor: 'role=table[name="metrics-2026-46.csv"]' }, { crop: 'section[aria-label="metrics-2026-46.csv"]' }],
  "chat.scrolled": [...openPm("文档整理"), ...waitCharts, { scroll: { target: LOG, to: "top" } }, { waitFor: btn("Scroll to bottom") }],
  "chat.notices": [{ patch: "ws-reconnecting" }, { patch: "health-driver" }, ...openPm("小林"), { waitFor: 'role=button[name*="Reconnecting"]' }],
  "chat.device-offline": [
    { patch: "device-offline" },
    { waitFor: `${LIST} >> role=button[name*="Reconnecting"]` },
    PAST_OFFLINE,
    { waitFor: `${LIST} >> role=button[name=/Tokyo Mini.*Offline/]` },
    { click: `${LIST} >> role=button[name*="Tokyo Mini"]` },
    { click: pmRow("东京小助手") },
    { waitFor: "text=Tokyo Mini is offline" },
  ],
  "chat.archived": [...ensureList, { click: `${LIST} >> role=button[name=/^Archived/]` }, { click: pmRow("旧博客") }, { waitFor: LOG }],
  "chat.scale-compact": [storage({ "agent-hub.uiScale": "sm" }), ...openPm("小林")],
  "chat.scale-xl": [storage({ "agent-hub.uiScale": "xl", "agent-hub.rightRail": "closed" }), ...openPm("小林")],
  "composer.focus": [...openPm("小林"), { focus: COMPOSER }, stickBottom, { crop: ".t-box" }],
  "composer.multiline": [
    ...openPm("小林"),
    typeInComposer("/hub:worker "),
    { press: "Enter" },
    { press: "Enter" },
    { press: "Enter" },
    { drag: { files: ["notes.md"], over: "[aria-label='Messages']", drop: true } },
    typeInComposer("第一行：先看超时日志"),
    { press: "Shift+Enter" },
    typeInComposer("第二行：再看缓存"),
    { press: "Shift+Enter" },
    typeInComposer("第三行：最后补测试"),
    stickBottom,
    { crop: ".t-box" },
  ],
  "composer.menu-commands": [...openPm("小林"), typeInComposer("/"), stickBottom, { crop: MENU }],
  "composer.menu-files": [...openPm("小林"), typeInComposer("@src"), stickBottom, { crop: MENU }],
  "composer.menu-worker": [{ patch: "vendors-mixed" }, ...openPm("小林"), typeInComposer("/hub:worker "), { waitFor: `${MENU} >> text=Add provider…` }, stickBottom, { crop: MENU }],
  "composer.menu-empty": [...openPm("小林"), typeInComposer("/zzz"), stickBottom, { crop: MENU }],
  "composer.blocked": [{ patch: "send-rejected" }, ...openPm("小林"), { guardedClick: btn("Not now") }, typeInComposer("/clear"), { press: "Escape" }, { guardedClick: btn("Send") }, { waitFor: "role=alert" }, { crop: ".t-box" }],
  "composer.drop": [...openPm("小林"), { drag: { files: ["notes.md", "screenshot.png"], over: "[aria-label='Messages']" } }, { crop: ".t-box" }],
  "rail.task-graph": [...openDone, { click: doneGraph }, { waitFor: "text=发布 1.4" }, { crop: SIDE }],
  "rail.graph-hover": [...openDone, { hover: doneGraph }, { crop: SIDE }],
  "rail.multi-graph": [...openDone, { waitFor: doneGraph }, { crop: SIDE }],
  "rail.workers": [{ patch: "workers-busy" }, ...openPm("阿青"), { crop: RAIL }],
  "rail.overview": [...openPm("小林"), { waitFor: RAIL }],
  "rail.overview-dark": [storage({ "agent-hub.uiTheme": "dark" }), ...openPm("小林"), { waitFor: RAIL }],
  "rail.overview-xl": [storage({ "agent-hub.uiScale": "xl" }), ...openPm("小林"), { waitFor: RAIL }],
  "rail.empty": [...openPm("项目经理"), { click: 'role=button[name="Show side panel"]' }, { waitFor: `${RAIL} >> text=Nothing running` }, { crop: RAIL }],
  "rail.completed": [...openDone, { waitFor: doneGraph }, { scroll: { target: `${SIDE} >> .t-panel-body`, to: "bottom" } }, { crop: SIDE }],
  "rail.blocker": [{ patch: "blocker-checking" }, ...openPm("小周"), { guardedClick: 'section[data-place="chat"] >> role=button[name="Done"]' }, { waitFor: 'section[data-place="chat"] button[aria-busy="true"]' }, { crop: RAIL }],
  "rail.long": [...openPm("阿青"), { crop: RAIL }],
  "rail.delivery": [...openPm("小林"), { waitFor: 'role=region[name="Work"] >> text=Flagged for PM' }, { crop: RAIL }],
  "worker.normal": [...openPm("小林"), { click: `${LOG} >> button:has-text("排查只读 Worker 超时")` }, { waitFor: "text=只读排查：为什么只读 Worker 偶发超时" }],
  "worker.busy": [{ patch: "workers-busy" }, ...openPm("小林"), { click: `${LOG} >> button:has-text("排查只读 Worker 超时")` }, { waitFor: btn("Stop", SIDE) }],
  "worker.menu": [...openPm("小林"), { click: 'role=log >> role=button[name*="排查只读 Worker 超时"]' }, { click: 'section[data-place="side"] >> role=button[name="More"]' }, { crop: "role=menu" }],
  "worker.report": [{ goto: "#/w/{w.timeout}" }, { waitFor: 'section[data-place="side"] >> text=复现路径' }, { scroll: { target: 'section[data-place="side"] >> role=log', to: "top" } }],
  "worker.report-details": [{ goto: "#/w/{w.timeout}" }, { waitFor: 'section[data-place="side"] >> text=复现路径' }, { scroll: { target: 'section[data-place="side"] >> role=log', to: "bottom" } }],
  "worker.report-xl": [storage({ "agent-hub.uiScale": "xl" }), { goto: "#/w/{w.timeout}" }, { waitFor: 'section[data-place="side"] >> text=复现路径' }, { scroll: { target: 'section[data-place="side"] >> role=log', to: "top" } }],
  "worker.report-details-xl": [storage({ "agent-hub.uiScale": "xl" }), { goto: "#/w/{w.timeout}" }, { waitFor: 'section[data-place="side"] >> text=复现路径' }, { scroll: { target: 'section[data-place="side"] >> role=log', to: "bottom" } }],
  "worker.ended": [...openPm("小林"), { click: `${LOG} >> button:has-text("按厂商配置换会话阈值")` }, { waitFor: "text=把 AUTO_RENEW_CONTEXT_TOKENS 改成按厂商配置" }],
  "router.normal": openRouter,
  "router.decision-files": [...openRouter, { guardedClick: btn("Next question", ROUTER_LOG) }, { waitFor: 'role=group[name="Question"] >> text=证书续期要不要改成自动' }],
  "router.empty": openRouter,
  "router.tray-many": [...openRouter, { waitFor: 'role=group[name="Waiting for you"] >> role=region >> nth=1' }, stickBottom],
  "router.timeline": [...openRouter, { scroll: { target: ROUTER_LOG, to: "bottom" } }],
  "router.working": [{ patch: "router-working" }, ...openRouter, { waitFor: 'role=img[name="Working"]' }],
  "router.failed": [{ patch: "router-failed" }, ...openRouter, { waitFor: btn("Try again", ROUTER_LOG) }],
  "router.offline-card": [
    { patch: "device-offline" },
    { waitFor: `${LIST} >> role=button[name*="Reconnecting"]` },
    PAST_OFFLINE,
    ...openRouter,
    { waitFor: `${LIST} >> role=button[name=/Tokyo Mini.*Offline/]` },
    { waitFor: "text=夜间构建要不要挪到凌晨 3 点" },
    { waitFor: "section[data-place=chat] >> text=Offline" },
  ],
  "router.model-picker": [{ patch: "vendors-mixed" }, ...openRouter, { click: 'role=button[name^="Model:"]' }, { crop: POPOVER }],
  "router.model-picker-hover": [{ patch: "vendors-mixed" }, ...openRouter, { click: 'role=button[name^="Model:"]' }, { click: 'role=menuitem[name^="Provider:"]' }, { hover: `${POPOVER} >> role=menuitemradio[name^="Claude Code"]` }, { crop: POPOVER }],
  "router.model-picker-vendor": [{ patch: "router-vendor-agy" }, ...openRouter, { click: 'role=button[name^="Model:"]' }, { waitFor: `${POPOVER} >> role=menuitem[name^="Model:"]` }, { crop: POPOVER }],
  "router.model-picker-long": [{ patch: "models-long-names" }, ...openRouter, { click: 'role=button[name^="Model:"]' }, { crop: POPOVER }],

  "profile.normal": openProfile("小林"),
  "profile.capabilities": [...openProfile("小林"), { click: projectAction("Capabilities") }, { waitFor: 'role=searchbox[name="Search capabilities"]' }],
  "profile.trigger-form": [...openProfile("阿青"), { click: projectAction("Triggers") }, { click: btn("New trigger") }, { type: { into: 'role=dialog >> role=textbox[name="Name"]', text: "x".repeat(41) } }, { waitFor: "role=dialog >> role=alert" }, { crop: DIALOG }],
  "profile.triggers": [{ patch: "triggers-mixed" }, ...openProfile("阿青"), { click: projectAction("Triggers") }, { waitFor: 'role=switch[name="等规则库发版"]' }],
  "profile.memory-open": [{ patch: "memory-files" }, ...openProfile("小林"), { click: projectAction("Memory") }, { click: btn("conventions.md") }, { waitFor: 'role=textbox[name="conventions.md"]' }, { crop: 'section[data-place="side"]' }],
  "profile.history": [...openProfile("阿青"), { click: 'role=menuitem[name^="History"]' }, { crop: 'role=region[name="History"]' }],
  "profile.folders": [...openProfile("小林"), { click: projectAction("Folder") }, { waitFor: 'role=region[name="Files"]' }],
  "profile.history-hover": [...openProfile("阿青"), { click: 'role=menuitem[name^="History"]' }, { hover: 'role=region[name="History"] >> role=button[name="Undo"]' }, { crop: 'role=region[name="History"]' }],
  "profile.history-empty": [...openProfile("项目经理"), { click: 'role=menuitem[name^="History"]' }, { crop: 'role=region[name="History"]' }],
  "profile.new-session-confirm": [...openProfile("小林"), { click: 'role=menuitem[name="New session"]' }, { crop: TOP_DIALOG }],
  "profile.archive-confirm": [...openProfile("小林"), { click: 'role=menuitem[name="Archive"]' }, { crop: TOP_DIALOG }],
  "profile.archived": [...ensureList, { click: `${LIST} >> role=button[name=/^Archived/]` }, { click: pmRow("旧博客") }, { waitFor: LOG }, { click: `section[data-place="chat"] >> role=heading >> role=button` }, { waitFor: profileScope("旧博客") }],
  "profile.vendor-unavailable": [{ patch: "vendors-mixed" }, ...openProfile("老马"), { click: '.t-menu-facts >> text=Model' }, { waitFor: '.t-menu-facts' }],
  "profile.long": openProfile("一个名字特别特别长的项目经理用来测试左栏和顶栏会不会被撑开"),
  "new-pm.default": [...ensureList, { click: btn("New project manager on Studio Mac", LIST) }, { crop: DIALOG }],
  "new-pm.more": [...ensureList, { click: btn("New project manager on Studio Mac", LIST) }, { click: btn("Main folder", DIALOG) }, { crop: 'role=dialog[name="Main folder"]' }],
  "new-pm.select-open": [...ensureList, { click: btn("New project manager on Studio Mac", LIST) }, { click: btn("Model", DIALOG) }, { click: 'role=menuitem[name^="Model:"]' }, { crop: '[role="menu"]:has([role="menuitemradio"])' }],
  "new-pm.invalid": [...ensureList, { click: btn("New project manager on Studio Mac", LIST) }, { type: { into: `${DIALOG} >> role=textbox >> nth=0`, text: "一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十一" } }, { crop: DIALOG }],
  "new-pm.devices": [...ensureList, { click: btn("New project manager on Studio Mac", LIST) }, { crop: DIALOG }],
  "new-pm.more-hover": [...ensureList, { click: btn("New project manager on Studio Mac", LIST) }, { hover: btn("Main folder", DIALOG) }, { crop: DIALOG }],
  "new-pm.device-open": [...ensureList, { click: btn("New project manager on Studio Mac", LIST) }, { click: btn("Studio Mac", DIALOG) }, { crop: "role=menu" }],
  "settings.general": [...openSettings("General"), { crop: DIALOG }],
  "settings.providers": [{ patch: "vendors-mixed" }, ...openSettings("Providers"), { crop: DIALOG }],
  "settings.providers-account": [{ patch: "vendors-mixed" }, ...openSettings("Providers"), { click: `${DIALOG} >> role=button[name^="Claude Code"]` }, { waitFor: `${DIALOG} >> role=region[name="Claude Code"]` }, { crop: DIALOG }],
  "settings.providers-multi": [{ patch: "vendors-mixed" }, ...openSettings("Providers"), { click: `${DIALOG} >> role=button[name^="Pi"]` }, { waitFor: `${DIALOG} >> role=region[name="Pi"]` }, { crop: DIALOG }],
  "settings.providers-signout": [
    { patch: "vendors-mixed" },
    ...openSettings("Providers"),
    { click: `${DIALOG} >> role=button[name^="Claude Code"]` },
    { click: `${DIALOG} >> role=region[name="Claude Code"] >> role=button[name="Sign out"]` },
    { waitFor: `${DIALOG} >> text=Sign out of Claude Code?` },
    { crop: DIALOG },
  ],
  "settings.providers-busy": [{ patch: "provider-installing" }, ...openSettings("Providers"), { waitFor: "text=Installing package…" }, { crop: DIALOG }],
  "settings.providers-sign-in": [{ patch: "provider-login-code" }, ...openSettings("Providers"), { click: `${DIALOG} >> role=button[name^="DeepSeek"]` }, { waitFor: `${DIALOG} >> role=region[name^="Sign in to"]` }, { crop: DIALOG }],
  "settings.providers-claude-remote": [
    { patch: "provider-claude-signed-out" },
    ...openSettings("Providers"),
    { click: 'role=combobox[name="Computer"]' },
    { click: 'role=option[name="Tokyo Mini"]' },
    { click: `${DIALOG} >> role=button[name^="Claude Code"]` },
    { waitFor: `${DIALOG} >> role=button[name="Open sign-in page"]` },
    { crop: DIALOG },
  ],
  "settings.providers-error": [{ patch: "provider-failed" }, ...openSettings("Providers"), { crop: DIALOG }],
  "settings.sync-preview": [{ patch: "vendor-sync-preview" }, { patch: "vendors-mixed" }, ...openSettings("Capabilities"), { click: btn("CLI config sync", DIALOG) }, { waitFor: 'role=region[name="CLI config sync"] >> text=MCP servers' }, { crop: DIALOG }],
  "settings.providers-account-xl": [storage({ "agent-hub.uiScale": "xl" }), { patch: "vendors-mixed" }, ...openSettings("Providers"), { click: `${DIALOG} >> role=button[name^="Claude Code"]` }, { waitFor: `${DIALOG} >> role=region[name="Claude Code"]` }, { crop: DIALOG }],
  "settings.providers-sign-in-xl": [storage({ "agent-hub.uiScale": "xl" }), { patch: "provider-login-code" }, ...openSettings("Providers"), { click: `${DIALOG} >> role=button[name^="DeepSeek"]` }, { waitFor: `${DIALOG} >> role=region[name^="Sign in to"]` }, { crop: DIALOG }],
  "settings.capabilities": [...openSettings("Capabilities"), { waitFor: `${DIALOG} >> role=searchbox[name="Search capabilities"]` }, { crop: DIALOG }],
  "settings.resources": [{ patch: "resources-attention" }, ...openSettings("Resources"), { waitFor: `${DIALOG} >> text=#42 Fix auth flow` }, { crop: DIALOG }],
  "settings.capabilities-expanded": [...openSettings("Capabilities"), { click: 'role=dialog >> button[aria-expanded="false"]:not([role="combobox"])' }, { waitFor: 'role=dialog >> button[aria-expanded="true"]' }, { crop: DIALOG }],
  "settings.resources-scrolled": [{ patch: "resources-attention" }, ...openSettings("Resources"), { waitFor: `${DIALOG} >> text=#42 Fix auth flow` }, { scroll: { target: `${DIALOG} >> .t-panel-body`, to: "bottom" } }, { crop: DIALOG }],
  "settings.computers": [...openSettings("Computers"), { crop: DIALOG }],
  "settings.computers-multi": [{ patch: "account-approvals" }, ...openSettings("Computers"), { waitFor: `${DIALOG} >> text=042 917` }, { crop: DIALOG }],
  "settings.computers-remove": [...openSettings("Computers"), { click: btn("More for Tokyo Mini") }, { click: 'role=menuitem[name="Remove"]' }, { waitFor: "text=Remove Tokyo Mini?" }, { crop: DIALOG }],
  "settings.security": [...openSettings("Security & Access"), { crop: DIALOG }],
  "settings.security-open": [{ patch: "browsers-multi" }, ...openSettings("Security & Access"), { click: 'role=dialog >> role=button[name^="More for"]' }, { waitFor: "role=menu" }, { crop: ".t-window" }],
  "settings.long": [
    { patch: "account-long-name" },
    ...openSettings("Computers"),
    { click: btn("Use my own relay", DIALOG) },
    { type: { into: `${DIALOG} >> role=textbox[name="Relay URL"]`, text: "https://relay-server-with-an-unusually-long-subdomain-name.organization-internal-network.example.com" } },
    { crop: DIALOG },
  ],
  "settings.tabs-top": [...openSettings("General"), { crop: DIALOG }],
  "settings.nav-hover": [...openSettings("General"), { hover: 'role=button[name="Providers"]' }, { crop: DIALOG }],
  "settings.button-hover": [...openSettings("General"), { hover: btn("Close", DIALOG) }, { crop: DIALOG }],
  "settings.group-hover": [{ patch: "browsers-multi" }, ...openSettings("Security & Access"), { hover: 'role=dialog >> role=button[name^="More for"]' }, { crop: DIALOG }],
  "settings.scale-menu-open": [...openSettings("General"), { click: 'role=combobox[name="Interface scale"]' }, { waitFor: 'role=option[name="Compact"]' }, { crop: DIALOG }],
  "settings.row-hover": [{ patch: "vendors-mixed" }, ...openSettings("Providers"), { hover: `${DIALOG} >> role=button[name^="DeepSeek"] >> nth=0` }, { crop: DIALOG }],
  "settings.capabilities-tab-hover": [...openSettings("Capabilities"), { click: 'role=combobox[name="Applies to"]' }, { hover: 'role=option[name="Router"]' }, { crop: ".t-window" }],
  "settings.resources-expanded": [{ patch: "resources-attention" }, ...openSettings("Resources"), { waitFor: "text=#42 Fix auth flow" }, { scroll: { target: ".t-window .t-panel-body", to: "bottom" } }, { waitFor: "text=Can be freed" }, { crop: DIALOG }],
  "settings.focus": [...openSettings("General"), { focus: 'role=combobox[name="Interface scale"]' }, { press: "Tab" }, { crop: DIALOG }],
  "settings.scale-compact": [storage({ "agent-hub.uiScale": "sm" }), ...openSettings("General"), { crop: DIALOG }],
  "settings.scale-xl": [storage({ "agent-hub.uiScale": "xl" }), ...openSettings("General"), { crop: DIALOG }],
  "settings.resources-delete": [{ patch: "resources-attention" }, ...openSettings("Resources"), { waitFor: `${DIALOG} >> text=#42 Fix auth flow` }, { click: `${DIALOG} >> text=#42 Fix auth flow` }, { crop: TOP_DIALOG }],
  "m-settings.home": [{ patch: "quota-normal" }, ...openMobileSettings()],
  "m-settings.capabilities-long-xl": [
    storage({ "agent-hub.uiScale": "xl" }),
    ...openMobileSettings("Capabilities"),
    { click: 'role=tab[name="Project"]' },
    { click: 'role=button[name^="Project: "]' },
    { click: 'role=radio[name^="一个名字特别特别长"]' },
    { waitFor: 'role=searchbox[name="Search capabilities"]' },
  ],
  "m-settings.row-press": [...openMobileSettings(), { hold: 'role=main >> role=button[name^="Notifications"]' }],
  "m-settings.scale": openMobileSettings("Interface scale"),
  "m-settings.notifications": openMobileSettings("Notifications"),
  "m-settings.providers": [{ patch: "vendors-mixed" }, ...openMobileSettings("Providers")],
  "m-settings.providers-account": [{ patch: "vendors-mixed" }, ...openMobileSettings("Providers"), { click: 'role=main >> role=button[name^="Claude Code"]' }, { waitFor: 'role=region[name="Claude Code"]' }],
  "m-settings.vendor-sync": [{ patch: "vendor-sync-preview" }, { patch: "vendors-mixed" }, ...openMobileSettings("Vendor sync")],
  "m-settings.capabilities": [...openMobileSettings("Capabilities"), { waitFor: 'role=searchbox[name="Search capabilities"]' }],
  "m-settings.resources": [{ patch: "resources-attention" }, ...openMobileSettings("Resources"), { waitFor: "text=#42 Fix auth flow" }],
  "m-settings.computers": openMobileSettings("Computers"),
  "m-settings.sign-in": openMobileSettings("Sign in on another device"),
  "m-settings.browsers": [{ patch: "browsers-multi" }, ...openMobileSettings("Signed-in browsers")],
  "m-settings.drawer-confirm": [...openMobileSettings("Signed-in browsers"), { click: btn("Sign out all browsers…") }, { crop: DIALOG }],
  "m-settings.drawer-form": [...openMobileSettings("Computers"), { click: 'role=main >> role=button[name^="Tokyo Mini"]' }, { click: "text=Rename…" }, { crop: DIALOG }],
  "quota.normal": openQuota("quota-normal"),
  "quota.max": openQuota("quota-max"),
  "quota.short-window": openQuota("quota-max"),
  "quota.rail": openQuota("quota-normal"),
  ...widthSteps(),
  ...newPmKeyboardSteps(),
};

function widthSteps(): Record<string, ScreenStep[]> {
  const ready: Partial<Record<string, ScreenStep[]>> = {
    providers: [{ waitFor: `${DIALOG} >> role=button[name^="DeepSeek"]` }],
    capabilities: [{ waitFor: `${DIALOG} >> role=searchbox[name="Search capabilities"]` }],
    resources: [{ waitFor: `${DIALOG} >> text=#42 Fix auth flow` }],
  };
  const patches: Partial<Record<string, ScreenStep[]>> = {
    providers: [{ patch: "vendors-mixed" }],
    resources: [{ patch: "resources-attention" }],
  };
  const dialog = WIDTH_DIALOG_CASES.flatMap((c) =>
    WIDTH_CATEGORIES.map((cat): [string, ScreenStep[]] => [
      `settings.${c.key}-${cat.id}`,
      [
        storage({ "agent-hub.uiScale": c.scale }),
        ...(patches[cat.id] ?? []),
        ...openSettings(cat.tab),
        { waitFor: SETTINGS_NAV },
        ...(ready[cat.id] ?? []),
        { crop: DIALOG },
      ],
    ]),
  );
  return Object.fromEntries(dialog);
}

function newPmKeyboardSteps(): Record<string, ScreenStep[]> {
  const NEW_PM = 'role=dialog[name="New project manager"]';
  const open: ScreenStep[] = [
    { patch: "folder-picker-available" },
    ...ensureList,
    { click: btn("New project manager on Studio Mac", LIST) },
    { type: { into: `${NEW_PM} >> role=textbox[name="Name"]`, text: "Keyboard" } },
    { waitFor: `${NEW_PM} >> role=textbox[name="Memory"]` },
    { focus: `${NEW_PM} >> role=textbox[name="Name"]` },
  ];
  return Object.fromEntries(
    NEW_PM_KEYBOARD_STOPS.map((stop, i): [string, ScreenStep[]] => [
      `new-pm.kb-${String(i + 1).padStart(2, "0")}-${stop.id}`,
      [...open, ...(stop.id === "name" ? [] : [{ tabTo: `${NEW_PM} >> role=${stop.role}[name="${stop.name}"]` }]), { crop: NEW_PM }],
    ]),
  );
}

/** 一张要截的图：一个界面配一个视口。 */
export interface Shot {
  /** `<界面 id>@<视口>`，也是文件名（不带扩展名）。 */
  key: string;
  screen: ScreenSpec;
  viewport: ViewportName;
}

/**
 * 后置：清单里每个界面按它的每个视口各出一张，顺序同清单；key 不重复。
 * only 给了就只留 id 或区域在里面的界面；写了清单里没有的 id 或区域抛 RangeError。
 */
export function expandShots(inventory: readonly ScreenSpec[], only?: readonly string[]): Shot[] {
  if (only !== undefined) {
    const unknown = only.filter((name) => !inventory.some((spec) => spec.id === name || spec.area === name));
    if (unknown.length > 0) throw new RangeError(`清单里没有这些界面或区域：${unknown.join("、")}`);
  }
  const picked = only === undefined ? inventory : inventory.filter((spec) => only.includes(spec.id) || only.includes(spec.area));
  const shots = picked.flatMap((screen) => screen.viewports.map((viewport) => ({ key: `${screen.id}@${viewport}`, screen, viewport })));
  const keys = new Set(shots.map((shot) => shot.key));
  if (keys.size !== shots.length) throw new Error("清单里有重复的界面 id");
  return shots;
}

/**
 * 把图分给评委：同一区域的尽量在一批，每批不超过 batchSize 张，哨兵图平均混进各批。
 * 后置：每张图恰好在一批里；批数够时，哨兵图不和同一界面同一视口的图在一批；
 * seed 相同分法相同，换 seed 批内顺序不同（两家评委用不同的 seed，抵消先后次序的影响）。
 * batchSize 不是正整数抛 RangeError。
 */
export function batchShots<T extends Pick<Shot, "screen" | "viewport">>(shots: readonly T[], sentinels: readonly T[], seed: number, batchSize: number): T[][] {
  if (!Number.isInteger(batchSize) || batchSize <= 0) throw new RangeError(`批大小 ${batchSize} 不是正整数`);
  const total = shots.length + sentinels.length;
  if (total === 0) return [];
  const count = Math.ceil(total / batchSize);
  const batches: T[][] = Array.from({ length: count }, () => []);
  sentinels.forEach((shot, i) => batches[count - 1 - (i % count)]!.push(shot));
  const same = (a: T, b: T) => a.screen.id === b.screen.id && a.viewport === b.viewport;
  for (const shot of shots) {
    const open = batches.filter((b) => b.length < batchSize);
    (open.find((b) => !b.some((other) => same(other, shot))) ?? open[0]!).push(shot);
  }
  const random = mulberry32(seed);
  return batches.map((batch) => shuffle(batch, random));
}

/** 按 seed 打乱，同样的 seed 同样的顺序。 */
export function seededShuffle<T>(items: readonly T[], seed: number): T[] {
  return shuffle(items, mulberry32(seed));
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffle<T>(items: readonly T[], random: () => number): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

/**
 * 把一家评委的各批排成波次：每个波次里两家评委合起来不超过 JUDGE_MAX_CONCURRENT 个 Worker，前一波全部交卷后一波才开工。
 * 后置：返回每个波次里的批次下标（两家用同一套波次）；每批恰好在一个波次里，顺序不变。
 */
export function judgeWaves(batchCount: number, judgeCount: number): number[][] {
  if (!Number.isInteger(batchCount) || batchCount < 0) throw new RangeError(`批数 ${batchCount} 不对`);
  if (!Number.isInteger(judgeCount) || judgeCount <= 0 || judgeCount > JUDGE_MAX_CONCURRENT) throw new RangeError(`评委数 ${judgeCount} 不对`);
  const perWave = Math.floor(JUDGE_MAX_CONCURRENT / judgeCount);
  const waves: number[][] = [];
  for (let i = 0; i < batchCount; i += perWave) waves.push(Array.from({ length: Math.min(perWave, batchCount - i) }, (_, k) => i + k));
  return waves;
}

const STATE_TITLES: Record<ScreenState, string> = { normal: "正常", empty: "空", loading: "加载中", error: "出错", long: "超长", busy: "在忙" };

/** 给用户看的界面清单（Markdown）：按区域分组，每行是名字、视口、状态、怎么到达，最后是界面数和图数。 */
export function inventoryMarkdown(inventory: readonly ScreenSpec[]): string {
  const cell = (text: string) => text.replaceAll("|", "\\|").replaceAll("\n", " ");
  const lines = ["# 界面清单", ""];
  for (const area of SCREEN_AREAS) {
    const specs = inventory.filter((spec) => spec.area === area);
    if (specs.length === 0) continue;
    lines.push(`## ${AREA_TITLES[area]}`, "", "| 界面 | 视口 | 状态 | 怎么到达 |", "| --- | --- | --- | --- |");
    for (const spec of specs) lines.push(`| ${cell(spec.title)}（\`${spec.id}\`） | ${spec.viewports.join("、")} | ${STATE_TITLES[spec.state]} | ${cell(spec.how)} |`);
    lines.push("");
  }
  const shots = inventory.reduce((n, spec) => n + spec.viewports.length, 0);
  lines.push(`合计：${inventory.length} 个界面，${shots} 张图。`);
  return `${lines.join("\n")}\n`;
}
