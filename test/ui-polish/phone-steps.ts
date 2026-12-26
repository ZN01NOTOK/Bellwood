import type { ScreenStep } from "./screens.ts";
import { LOG, DIALOG, btn, waitCharts, stickBottom, typeInComposer } from "./screen-actions.ts";

function phoneSteps(): Record<string, ScreenStep[]> {
  const LIST = 'section[aria-label="Studio Mac"]:not(nav *)';
  const RAIL = 'role=complementary[name="Work panel"]';
  const ROUTER_LOG = 'role=log[name="Router timeline"]';
  const MENU = 'div:has(> ul[role="listbox"]), div:has(> p:text-matches("^No matching"))';
  const ensureList: ScreenStep[] = [
    { waitFor: LIST },
  ];
  const pmRow = (name: string) => `.project-row :is(button:has([title="${name}"]), button[title="${name}"])`;
  const openPm = (name: string): ScreenStep[] => [...ensureList, { click: pmRow(name) }, { waitFor: LOG }];
  const openRouter: ScreenStep[] = [{ waitFor: 'role=button[name=/^Router/]' }, { click: 'role=button[name=/^Router/]' }, { waitFor: ROUTER_LOG }];
  const profileScope = (name: string) => `[aria-label="${name}'s settings"]`;
  const openProfile = (name: string): ScreenStep[] => [...openPm(name), { click: `role=button[name="View ${name}'s profile"]` }, { waitFor: profileScope(name) }];
  return {
    "shell.loading": [{ patch: "state-pending" }, { waitFor: "text=Loading…" }],
    "sidebar.long": [...ensureList, { scroll: { target: `${LIST} >> .page-fade`, to: 600 } }],
    "chat.normal": openPm("小林"),
    "chat.empty": openPm("项目经理"),
    "chat.busy": [{ patch: "session-working" }, ...openPm("小林"), { waitFor: btn("Stop") }],
    "chat.progress-running": [{ patch: "progress-running" }, ...openPm("小林"), { waitFor: `${LOG} >> [data-checklist]` }, stickBottom],
    "chat.progress-wakeup-waiting": [{ patch: "progress-wakeup-waiting" }, ...openPm("小林"), { waitFor: `${LOG} >> text=看看 Worker 都做到哪了` }, stickBottom],
    "chat.progress-open": [{ patch: "progress-done" }, ...openPm("小林"), stickBottom, { click: `${LOG} >> role=button[name=/Worked for/] >> nth=-1` }, { waitFor: `${LOG} >> [data-checklist]` }, stickBottom],
    "chat.progress-step-open": [
      { patch: "progress-done" },
      ...openPm("小林"),
      stickBottom,
      { click: `${LOG} >> role=button[name=/Worked for/] >> nth=-1` },
      { click: `${LOG} >> [data-checklist-item="s2"] >> role=button` },
      { waitFor: `${LOG} >> text=gh pr list` },
      stickBottom,
    ],
    "chat.markdown": [...openPm("文档整理"), ...waitCharts, { waitFor: "text=1.5 发布说明" }, stickBottom],
    "chat.ask-answered": openPm("阿青"),
    "chat.decision-files": [...openPm("柚子"), { waitFor: "text=回归核对清单" }],
    "chat.failed": [...openPm("Momo"), { waitFor: "text=Translate the weekly draft into Japanese" }, { waitFor: "text=Post the summary to the team channel" }],
    "chat.notices": [{ patch: "ws-reconnecting" }, { patch: "health-driver" }, ...openPm("小林"), { waitFor: "text=找不到 Claude" }, { waitFor: "text=Reconnecting…" }],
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
      { crop: "[data-multiline]" },
    ],
    "composer.menu-commands": [...openPm("小林"), typeInComposer("/"), stickBottom, { crop: MENU }],
    "rail.page-mobile": [...openPm("小林"), { click: 'role=button[name=/Show work panel/]' }, { waitFor: RAIL }, { crop: RAIL }],
    "worker.normal": [...openPm("小林"), { click: `${LOG} >> button:has-text("排查只读 Worker 超时")` }, { waitFor: "text=只读排查：为什么只读 Worker 偶发超时" }],
    "router.normal": openRouter,
    "router.empty": openRouter,
    "router.tray-many": [...openRouter, { click: btn("Show more", "role=main") }],
    "router.model-drawer-mobile": [{ patch: "vendors-mixed" }, ...openRouter, { click: 'role=button[name^="Router model"]' }, { crop: DIALOG }],
    "profile.normal": openProfile("小林"),
    "profile.capabilities": [...openProfile("小林"), { click: `${profileScope("小林")} >> role=button[name^="Capabilities"]` }, { waitFor: 'role=button[name="Back to Info"]' }],
    "new-pm.default": [...ensureList, { click: btn("New project manager", LIST) }, { crop: DIALOG }],
    "new-pm.select-open": [
      ...ensureList,
      { click: btn("New project manager", LIST) },
      { click: btn("More settings", DIALOG) },
      { click: 'role=combobox[name="Model"]' },
      { waitFor: "role=listbox" },
      { crop: '[data-slot="select-content"]' },
    ],
  };
}

export const PHONE_STEPS = phoneSteps();
