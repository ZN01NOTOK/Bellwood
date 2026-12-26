import { act, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import type { TriggerRecord } from "../shared/index.ts";
import { App } from "./App.tsx";
import {
  FakeApi,
  FakeWebSocket,
  changeOf,
  installFakeWebSocket,
  makeConvSnapshot,
  makePm,
  makeTrigger,
  makeSnapshot,
  makeSystemMessage,
  openFirstConversation,
} from "./test-utils.ts";

let api: FakeApi;
let ws: FakeWebSocket;

async function openProfile(triggers = [makeTrigger()]) {
  const snap = makeSnapshot({ pms: [makePm({ id: 1, name: "小林" })], triggers });
  openFirstConversation(snap);
  api = new FakeApi(snap);
  api.install();
  installFakeWebSocket();
  render(<App />);
  await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
  ws = FakeWebSocket.last;
  act(() => ws.open());
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "View 小林's profile" }));
  const page = screen.getByRole("complementary", { name: "小林's settings" });
  const nav = await within(page).findByRole("navigation", { name: "Project manager settings pages" });
  await user.click(within(nav).getByRole("button", { name: /^Triggers/ }));
  const group = await within(page).findByRole("region", { name: "Triggers" });
  return { user, group };
}

describe("触发器组", () => {
  it("treats internal events as events even with a legacy command and next run", async () => {
    const { user, group } = await openProfile([makeTrigger({
      command: "[event: report]", event: { kind: "report", serial: 3, check: "private-check" },
      lastStatus: "failed", lastError: "Timeout running private-check",
    })]);
    expect(group.innerHTML).not.toMatch(/Command of|private-check|Next /);
    await user.click(within(group).getByText("Worker report"));
    expect(group).toHaveTextContent("3+ sequential Workers");
    expect(group).toHaveTextContent("Separate PM message");
    expect(group).toHaveTextContent("Event trigger error");
    expect(group).not.toHaveTextContent("Timeout running");
    expect(group.innerHTML).not.toMatch(/private-check|\[event:/);
  });

  it("每个触发器一行：名字，下面是来源和状态（各自一段，不用逗号拼）；只有失败才显示上次结果，悬停看原因", async () => {
    const { group } = await openProfile([
      makeTrigger({ id: 1, name: "晨报" }),
      makeTrigger({ id: 2, name: "巡检", command: "hub clock --every 120m", lastStatus: "failed", lastError: "会话起不来" }),
      makeTrigger({ id: 3, name: "周报", enabled: false, lastStatus: "sent" }),
    ]);
    expect(within(group).getByText("晨报")).toBeInTheDocument();
    expect(within(group).getAllByText("Daily 09:00")).toHaveLength(2);
    expect(within(group).getAllByText(/^Next /).length).toBeGreaterThan(0);
    expect(within(group).queryByText(/，/)).not.toBeInTheDocument();
    expect(within(group).queryByText("还没跑过")).not.toBeInTheDocument();
    expect(within(group).getByText("Every 2h")).toBeInTheDocument();
    expect(within(group).getByText("Last run failed")).toHaveAttribute("title", "会话起不来");
    expect(within(group).getByText("Paused")).toBeInTheDocument();
    expect(within(group).queryByText("上次成功")).not.toBeInTheDocument();
    expect(within(group).getByRole("switch", { name: "晨报 enabled" })).toBeChecked();
    expect(within(group).getByRole("switch", { name: "周报 enabled" })).not.toBeChecked();
  });

  it("命令触发器：写在等什么；命令本身收起，点开才看得到", async () => {
    const command = "until gh pr checks 12; do sleep 60; done";
    const { user, group } = await openProfile([
      makeTrigger({ id: 1, name: "等检查", command, once: true, nextFireAt: null }),
      makeTrigger({ id: 2, name: "盯日志", command: "tail -f app.log", nextFireAt: null }),
    ]);
    expect(within(group).getByText("Waiting for a result")).toBeInTheDocument();
    expect(within(group).getByText("Waiting for events")).toBeInTheDocument();
    expect(within(group).queryByText(command)).not.toBeInTheDocument();
    const toggle = within(group).getByRole("button", { name: "Command of 等检查" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    await user.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(within(group).getByText(command)).toBeInTheDocument();
    expect(within(group).queryByText("tail -f app.log")).not.toBeInTheDocument();
  });

  it("结束的收在 Ended 里，最近的在前；写清怎么结束的，过期和已关闭的不能再打开，失败的可以", async () => {
    const ended = (id: number, name: string, status: TriggerRecord["status"], over: Partial<TriggerRecord> = {}) =>
      makeTrigger({ id, name, status, enabled: false, once: true, command: "true", nextFireAt: null, updatedAt: id, ...over });
    const { user, group } = await openProfile([
      ended(1, "完成的", "completed"), ended(2, "过期的", "expired"), ended(3, "关闭的", "closed"),
      ended(4, "失败的", "failed", { lastStatus: "failed", lastError: "退出码 127" }),
    ]);
    expect(within(group).queryByText("完成的")).not.toBeInTheDocument();
    await user.click(within(group).getByRole("button", { name: /^Ended\s*4$/ }));
    expect(within(group).getAllByRole("switch").map((el) => el.getAttribute("aria-label"))).toEqual(["失败的 enabled", "关闭的 enabled", "过期的 enabled", "完成的 enabled"]);
    expect(within(group).getByText("Done")).toBeInTheDocument();
    expect(within(group).getByText("Expired")).toBeInTheDocument();
    expect(within(group).getByText("Closed with its graph or Worker")).toBeInTheDocument();
    expect(within(group).getByText("Stopped after failures")).toHaveAttribute("title", "退出码 127");
    expect(within(group).queryByText("Last run failed")).not.toBeInTheDocument();
    expect(within(group).getByRole("switch", { name: "过期的 enabled" })).toBeDisabled();
    expect(within(group).getByRole("switch", { name: "关闭的 enabled" })).toBeDisabled();
    await user.click(within(group).getByRole("switch", { name: "失败的 enabled" }));
    expect(api.callsTo("PUT", /^\/api\/triggers\/4$/).map((c) => c.body)).toEqual([{ enabled: true }]);
  });

  it("项目经理在对话里改了：这一行就地更新，失败标记还在；关掉再打开看到最新频率", async () => {
    const initial = makeTrigger({ id: 7, name: "日报", lastStatus: "failed", lastError: "上次超时" });
    const { user, group } = await openProfile([initial]);
    const edited = { ...initial, name: "晚报", command: "hub clock --daily 18:30" };
    act(() => ws.push(changeOf(11, "trigger.updated", { trigger: edited })));
    expect(await within(group).findByText("晚报")).toBeInTheDocument();
    expect(within(group).queryByText("日报")).not.toBeInTheDocument();
    expect(within(group).getByText("Daily 18:30")).toBeInTheDocument();
    expect(within(group).getByText("Last run failed")).toHaveAttribute("title", "上次超时");
    expect(within(group).getAllByRole("switch")).toHaveLength(1);
    await user.click(screen.getByRole("button", { name: "Back to profile" }));
    act(() => ws.push(changeOf(12, "trigger.updated", { trigger: { ...edited, command: "hub clock --every 30m" } })));
    await user.click(await screen.findByRole("button", { name: /^Triggers/ }));
    const reopened = await screen.findByRole("region", { name: "Triggers" });
    expect(within(reopened).getByText("Every 30m")).toBeInTheDocument();
    expect(within(reopened).queryByText("Daily 18:30")).not.toBeInTheDocument();
  });

  it("没有触发器：只有“新建”一行", async () => {
    const { group } = await openProfile([]);
    expect(within(group).getAllByRole("button").filter((b) => b.textContent !== "Done")).toHaveLength(1);
    expect(within(group).getByRole("button", { name: "New" })).toBeInTheDocument();
  });

  it("开关：暂停、恢复各发一次请求", async () => {
    const { user, group } = await openProfile();
    await user.click(within(group).getByRole("switch", { name: "晨报 enabled" }));
    expect(api.callsTo("PUT", /^\/api\/triggers\/1$/).map((c) => c.body)).toEqual([{ enabled: false }]);
    act(() => ws.push(changeOf(11, "trigger.updated", { trigger: makeTrigger({ enabled: false }) })));
    await user.click(await within(group).findByRole("switch", { name: "晨报 enabled" }));
    expect(api.callsTo("PUT", /^\/api\/triggers\/1$/).map((c) => c.body)).toEqual([{ enabled: false }, { enabled: true }]);
  });

  it("shows progress only while the toggle is pending and restores it on failure", async () => {
    const { user, group } = await openProfile();
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    api.setTriggerEnabled = async () => {
      await pending;
      return { status: 404, body: { error: "没有 #1 触发器" } };
    };
    const toggle = within(group).getByRole("switch", { name: "晨报 enabled" });
    await user.click(toggle);
    expect(toggle).toBeDisabled();
    expect(toggle).toHaveAttribute("aria-busy", "true");
    expect(toggle.querySelector(".loading-ring")).not.toBeNull();
    release();
    expect(await within(group).findByRole("alert")).toHaveTextContent("没有 #1 触发器");
    expect(toggle).toBeEnabled();
    expect(toggle).toBeChecked();
    expect(toggle.querySelector(".loading-ring")).toBeNull();
  });

  it("删除要二次确认：取消不删，确认才发请求", async () => {
    const { user, group } = await openProfile();
    await user.click(within(group).getByRole("button", { name: "Delete 晨报" }));
    expect(api.callsTo("DELETE", /triggers/)).toHaveLength(0);
    await user.click(within(group).getByRole("button", { name: "Cancel" }));
    expect(within(group).getByRole("switch", { name: "晨报 enabled" })).toBeInTheDocument();
    await user.click(within(group).getByRole("button", { name: "Delete 晨报" }));
    await user.click(within(group).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(api.callsTo("DELETE", /^\/api\/triggers\/1$/)).toHaveLength(1));
  });

  it("实时更新：别处新建、改、删，这边跟着变", async () => {
    const { group } = await openProfile([]);
    act(() => ws.push(changeOf(11, "trigger.updated", { trigger: makeTrigger({ id: 7, name: "新来的" }) })));
    expect(await within(group).findByText("新来的")).toBeInTheDocument();
    act(() => ws.push(changeOf(12, "trigger.updated", { trigger: makeTrigger({ id: 7, name: "新来的", lastStatus: "failed", lastError: "x" }) })));
    expect(await within(group).findByText("Last run failed")).toBeInTheDocument();
    act(() => ws.push(changeOf(13, "trigger.removed", { triggerId: 7 })));
    await waitFor(() => expect(within(group).queryByText("新来的")).not.toBeInTheDocument());
  });

  it("别的项目经理的触发器不显示", async () => {
    const { group } = await openProfile([makeTrigger({ id: 9, pmId: 2, name: "别人的" })]);
    expect(within(group).queryByText("别人的")).not.toBeInTheDocument();
  });
});

describe("新建表单", () => {
  const fill = async (user: ReturnType<typeof userEvent.setup>, group: HTMLElement, v: { name?: string; prompt?: string }) => {
    await user.click(within(group).getByRole("button", { name: "New" }));
    if (v.name) await user.type(within(group).getByRole("textbox", { name: "Name" }), v.name);
    if (v.prompt) await user.type(within(group).getByRole("textbox", { name: "Task" }), v.prompt);
  };
  const save = (user: ReturnType<typeof userEvent.setup>, group: HTMLElement) => user.click(within(group).getByRole("button", { name: "Save" }));

  it("每天：存成功后表单收起，请求体是 daily", async () => {
    const { user, group } = await openProfile([]);
    await fill(user, group, { name: "晨报", prompt: "整理进展" });
    await save(user, group);
    await waitFor(() => expect(within(group).getByRole("button", { name: "New" })).toBeInTheDocument());
    expect(api.callsTo("POST", /^\/api\/pms\/1\/triggers$/).map((c) => c.body)).toEqual([{ name: "晨报", body: "整理进展", daily: "09:00" }]);
  });

  it("每隔：小时换算成分钟", async () => {
    const { user, group } = await openProfile([]);
    await fill(user, group, { name: "巡检", prompt: "看一眼" });
    await user.click(within(group).getByRole("combobox", { name: "Repeat" }));
    await user.click(await screen.findByRole("option", { name: "Every" }));
    await user.clear(within(group).getByRole("textbox", { name: "Interval" }));
    await user.type(within(group).getByRole("textbox", { name: "Interval" }), "2");
    await save(user, group);
    await waitFor(() => expect(api.callsTo("POST", /triggers/)).toHaveLength(1));
    expect(api.callsTo("POST", /triggers/)[0]!.body).toEqual({ name: "巡检", body: "看一眼", everyMinutes: 120 });
  });

  const rowOf = (el: HTMLElement) => el.closest<HTMLElement>("[data-slot=settings-row]")!;
  const saveButton = (group: HTMLElement) => within(group).getByRole("button", { name: "Save" });

  it("空的：“保存”是灰的，不报错；只填了名字还是灰的", async () => {
    const { user, group } = await openProfile([]);
    await fill(user, group, {});
    expect(saveButton(group)).toBeDisabled();
    expect(within(group).queryByRole("alert")).not.toBeInTheDocument();
    await user.type(within(group).getByRole("textbox", { name: "Name" }), "晨报");
    expect(saveButton(group)).toBeDisabled();
    expect(within(group).queryByRole("alert")).not.toBeInTheDocument();
  });

  it.each([
    ["名字超长", { name: "名".repeat(41), prompt: "x" }, "Name", "Name can be at most 40 characters"],
    ["名字带【】", { name: "晨【报】", prompt: "x" }, "Name", "Name can't contain 【 or 】"],
  ])("%s：那一行下面马上写原因，输入框红边，“保存”是灰的", async (_label, v, field, message) => {
    const { user, group } = await openProfile([]);
    await user.click(within(group).getByRole("button", { name: "New" }));
    const input = within(group).getByRole("textbox", { name: field });
    await user.click(input);
    await user.paste(v.name);
    await user.type(within(group).getByRole("textbox", { name: "Task" }), v.prompt);
    expect(within(rowOf(input)).getByRole("alert")).toHaveTextContent(message);
    expect(within(group).getAllByRole("alert")).toHaveLength(1);
    expect(input).toHaveAttribute("aria-invalid", "true");
    expect(saveButton(group)).toBeDisabled();
  });

  it("合法：没有错误，“保存”能点", async () => {
    const { user, group } = await openProfile([]);
    await fill(user, group, { name: "晨报", prompt: "整理进展" });
    expect(within(group).queryByRole("alert")).not.toBeInTheDocument();
    expect(saveButton(group)).toBeEnabled();
  });

  it("多行输入在框里：没有边框和拖拽角，名字放在占位符里", async () => {
    const { user, group } = await openProfile([]);
    await fill(user, group, {});
    const prompt = within(group).getByRole("textbox", { name: "Task" });
    expect(prompt).toHaveClass("info-field", "resize-none");
    expect(prompt).toHaveAttribute("placeholder", "Task");
  });

  it("时间格式不对：频率那一行下面写原因，“保存”是灰的", async () => {
    const { user, group } = await openProfile([]);
    await fill(user, group, { name: "晨报", prompt: "x" });
    const time = within(group).getByRole("textbox", { name: "Time" });
    await user.clear(time);
    await user.type(time, "9点");
    expect(within(rowOf(time)).getByRole("alert")).toHaveTextContent("HH:MM");
    expect(saveButton(group)).toBeDisabled();
  });

  it("间隔小于 15 分钟：频率那一行下面写原因", async () => {
    const { user, group } = await openProfile([]);
    await fill(user, group, { name: "巡检", prompt: "x" });
    await user.click(within(group).getByRole("combobox", { name: "Repeat" }));
    await user.click(await screen.findByRole("option", { name: "Every" }));
    await user.click(within(group).getByRole("combobox", { name: "Unit" }));
    await user.click(await screen.findByRole("option", { name: "minutes" }));
    const every = within(group).getByRole("textbox", { name: "Interval" });
    await user.clear(every);
    await user.type(every, "5");
    expect(within(rowOf(every)).getByRole("alert")).toHaveTextContent("Use 15 minutes to 168 hours");
    expect(saveButton(group)).toBeDisabled();
  });

  it("30 个没结束的：“新建”不能点，旁边写已满；结束的不占名额", async () => {
    const many = [
      ...Array.from({ length: 30 }, (_, i) => makeTrigger({ id: i + 1, name: `触发器${i + 1}` })),
      makeTrigger({ id: 31, name: "旧的", status: "completed", enabled: false, nextFireAt: null }),
    ];
    const { group } = await openProfile(many);
    expect(within(group).getByRole("button", { name: /^New/ })).toBeDisabled();
    expect(within(group).getByText("30 max")).toBeInTheDocument();
  });

  it("后台拒绝：原因显示在按钮上面，表单保留", async () => {
    const { user, group } = await openProfile([]);
    api.addTrigger = () => ({ status: 409, body: { error: "未结束的触发器最多 30 个，现在有 30 个" } });
    await fill(user, group, { name: "晨报", prompt: "x" });
    await save(user, group);
    expect(await within(group).findByRole("alert")).toHaveTextContent("现在有 30 个");
    expect(within(group).getByRole("textbox", { name: "Name" })).toHaveValue("晨报");
  });

  it("取消：收起表单", async () => {
    const { user, group } = await openProfile([]);
    await fill(user, group, { name: "晨报" });
    await user.click(within(group).getByRole("button", { name: "Cancel" }));
    expect(within(group).queryByRole("textbox", { name: "Name" })).not.toBeInTheDocument();
  });
});

describe("对话里的到点消息", () => {
  it("一眼看出是系统发的：时钟 + 标题一行（没有头像），点开才看任务说明", async () => {
    const user = userEvent.setup();
    const message = makeSystemMessage({
      id: 5,
      text: "【触发器 #1「晨报」】定时提醒\n整理昨天的进展\n再看看报错",
      event: { event: "trigger.fire", triggerId: 1, name: "晨报", firedAt: 1_000 },
    });
    const snap = makeSnapshot({ pms: [makePm({ id: 1, name: "小林" })], conversations: [makeConvSnapshot([message])] });
    openFirstConversation(snap);
    api = new FakeApi(snap);
    api.install();
    installFakeWebSocket();
    render(<App />);
    const trigger = await screen.findByRole("button", { name: "晨报 定时提醒" });
    const block = trigger.closest("[data-event='trigger.fire']") as HTMLElement;
    expect(block).toHaveAttribute("data-side", "left");
    expect(block.querySelector("[data-slot='avatar']")).toBeNull();
    expect(within(block).queryByText(/整理昨天的进展/)).not.toBeInTheDocument();
    await user.click(trigger);
    const body = within(block).getByText(/整理昨天的进展/);
    expect(body.textContent).toBe("整理昨天的进展\n再看看报错");
    expect(body.parentElement).toHaveClass("text-xs", "text-muted-foreground");
    expect(block.textContent).not.toContain("【");
  });
});
