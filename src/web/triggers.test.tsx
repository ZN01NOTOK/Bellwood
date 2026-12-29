import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import type { TriggerRecord } from "../shared/index.ts";
import { SETTLE_MS } from "./limits.ts";
import { pointerClick } from "./test-pointer.ts";
import { TriggerGroup } from "./components/TriggerGroup.tsx";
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
  await import("./next/index.tsx");
  const snap = makeSnapshot({ pms: [makePm({ id: 1, name: "小林" })], triggers });
  openFirstConversation(snap);
  api = new FakeApi(snap);
  api.install();
  installFakeWebSocket();
  await act(async () => render(<App />));
  await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
  ws = FakeWebSocket.last;
  act(() => ws.open());
  const user = userEvent.setup();
  const chat = await screen.findByRole("region", { name: "小林" });
  await user.click(within(chat).getByRole("button", { name: "小林" }));
  await user.click(await screen.findByRole("menuitem", { name: /^Triggers/ }));
  const group = await screen.findByRole("region", { name: "Triggers" });
  return { user, group };
}

async function openRow(name: string) {
  await pointerClick(within(await screen.findByRole("group", { name })).getByRole("button"));
}

const button = (name: string) => screen.getByRole("button", { name });
const settle = () => act(() => new Promise<void>(resolve => setTimeout(resolve, SETTLE_MS)));

async function answer(verb: string, action: string) {
  const ask = await screen.findByRole("alertdialog", { name: verb });
  await settle();
  await pointerClick(within(ask).getByRole("button", { name: action }));
}

describe("Triggers", () => {
  const internal = () => makeTrigger({
    command: "[event: report]", event: { kind: "report", serial: 3, check: "private-check" },
    nextFireAt: 1_900_000_000_000, lastStatus: "failed", lastError: "Timeout running private-check",
  });

  function expectRedacted(view: HTMLElement) {
    expect(view.innerHTML).not.toMatch(/Command|Schedule|private-check|Next |Timeout running|\[event:/);
  }

  function expectEventDetails(view: HTMLElement) {
    expectRedacted(view);
    for (const text of ["3+ sequential Workers", "Script check", "Separate PM message", "Event trigger error"]) {
      expect(view).toHaveTextContent(text);
    }
  }

  it("treats internal events as events even with a legacy command and next run", async () => {
    const { group } = await openProfile([internal()]);
    expect(within(group).getByText("Worker report (failed)")).toBeVisible();
    expectRedacted(group);
    await openRow("晨报");
    const detail = await screen.findByRole("region", { name: "晨报" });
    expect(within(detail).getByText("Worker report")).toBeVisible();
    expectEventDetails(detail);
    await pointerClick(within(detail).getByRole("button", { name: "Back" }));
    expectRedacted(await screen.findByRole("region", { name: "Triggers" }));
  });

  it("keeps the phone trigger row and its expanded event details free of legacy commands and private errors", async () => {
    const { container } = render(<TriggerGroup pmId={1} triggers={[internal()]} />);
    const toggle = button("Worker report of 晨报");
    expect(screen.getByText("Last run failed")).toHaveAttribute("title", "Event trigger error");
    expectRedacted(container);
    await userEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expectEventDetails(container);
    await userEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expectRedacted(container);
  });

  it("shows schedules and switch states, with the last error in the detail", async () => {
    const { group } = await openProfile([
      makeTrigger({ id: 1, name: "晨报" }),
      makeTrigger({ id: 2, name: "巡检", command: "hub clock --every 120m", lastStatus: "failed", lastError: "会话起不来" }),
      makeTrigger({ id: 3, name: "周报", enabled: false, lastStatus: "sent" }),
    ]);
    expect(within(group).getAllByText("Daily at 09:00")).toHaveLength(2);
    expect(within(group).getByText("Failed")).toBeVisible();
    expect(within(group).getByRole("switch", { name: "晨报" })).toBeChecked();
    expect(within(group).getByRole("switch", { name: "周报" })).not.toBeChecked();
    await openRow("巡检");
    expect(screen.getByText("Every 2 hours")).toBeVisible();
    expect(screen.getByText("会话起不来")).toBeVisible();
  });

  it("reveals only the selected command", async () => {
    const command = "until gh pr checks 12; do sleep 60; done";
    const { group } = await openProfile([
      makeTrigger({ id: 1, name: "等检查", command, once: true, nextFireAt: null }),
      makeTrigger({ id: 2, name: "盯日志", command: "tail -f app.log", nextFireAt: null }),
    ]);
    expect(within(group).getAllByText("Command")).toHaveLength(2);
    expect(screen.queryByText(command)).toBeNull();
    await openRow("等检查");
    expect(screen.getByText(command)).toBeVisible();
    expect(screen.queryByText("tail -f app.log")).toBeNull();
  });

  it("locks expired and closed triggers but allows a failed trigger to restart", async () => {
    const ended = (id: number, name: string, status: TriggerRecord["status"], over: Partial<TriggerRecord> = {}) =>
      makeTrigger({ id, name, status, enabled: false, once: true, command: "true", nextFireAt: null, updatedAt: id, ...over });
    const { user, group } = await openProfile([
      ended(1, "完成的", "completed"), ended(2, "过期的", "expired"), ended(3, "关闭的", "closed"),
      ended(4, "失败的", "failed", { lastStatus: "failed", lastError: "退出码 127" }),
    ]);
    expect(within(group).getByText("Failed")).toBeInTheDocument();
    expect(within(group).getByRole("switch", { name: "过期的" })).toBeDisabled();
    expect(within(group).getByRole("switch", { name: "关闭的" })).toBeDisabled();
    await user.click(within(group).getByRole("switch", { name: "失败的" }));
    expect(api.callsTo("PUT", /^\/api\/triggers\/4$/).map((c) => c.body)).toEqual([{ enabled: true }]);
  });

  it("项目经理在对话里改了：这一行就地更新，失败标记还在；关掉再打开看到最新频率", async () => {
    const initial = makeTrigger({ id: 7, name: "日报", lastStatus: "failed", lastError: "上次超时" });
    const { user, group } = await openProfile([initial]);
    const edited = { ...initial, name: "晚报", command: "hub clock --daily 18:30" };
    act(() => ws.push(changeOf(11, "trigger.updated", { trigger: edited })));
    expect(await within(group).findByText("晚报")).toBeInTheDocument();
    expect(within(group).getByText("Failed")).toBeVisible();
    await openRow("晚报");
    expect(screen.getByText("Daily at 18:30")).toBeVisible();
    expect(screen.getByText("上次超时")).toBeVisible();
    await user.click(button("Back"));
    act(() => ws.push(changeOf(12, "trigger.updated", { trigger: { ...edited, command: "hub clock --every 30m" } })));
    await openRow("晚报");
    expect(screen.getByText("Every 30 min")).toBeVisible();
    expect(screen.queryByText("Daily at 18:30")).toBeNull();
  });

  it("offers creation on an empty list", async () => {
    const { group } = await openProfile([]);
    expect(within(group).getByText("No triggers yet")).toBeVisible();
    expect(button("New trigger")).toBeEnabled();
  });

  it("开关：暂停、恢复各发一次请求", async () => {
    const { user, group } = await openProfile();
    await user.click(within(group).getByRole("switch", { name: "晨报" }));
    expect(api.callsTo("PUT", /^\/api\/triggers\/1$/).map((c) => c.body)).toEqual([{ enabled: false }]);
    act(() => ws.push(changeOf(11, "trigger.updated", { trigger: makeTrigger({ enabled: false }) })));
    await user.click(await within(group).findByRole("switch", { name: "晨报" }));
    expect(api.callsTo("PUT", /^\/api\/triggers\/1$/).map((c) => c.body)).toEqual([{ enabled: false }, { enabled: true }]);
  });

  it("locks the pending toggle and retries the same change on failure", async () => {
    const { user, group } = await openProfile([makeTrigger({ revision: 1, toggleVersion: "first" })]);
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    api.setTriggerEnabled = async () => {
      await pending;
      return { status: 503, body: { error: "Unavailable" } };
    };
    const toggle = within(group).getByRole("switch", { name: "晨报" });
    await user.click(toggle);
    expect(toggle).toBeDisabled();
    release();
    expect(await within(group).findByRole("alert")).toHaveTextContent("Unavailable");
    expect(toggle).toBeEnabled();
    expect(toggle).toBeChecked();
    await settle();
    await pointerClick(button("Try again"));
    const request = { enabled: false, toggleVersion: "first" };
    expect(api.callsTo("PUT", /triggers/).map(c => c.body)).toEqual([request, request]);
    await screen.findByText("Try again");
    act(() => ws.push(changeOf(11, "trigger.updated", { trigger: makeTrigger({ revision: 2, enabled: false, toggleVersion: "paused" }) })));
    act(() => ws.push(changeOf(12, "trigger.updated", { trigger: makeTrigger({ revision: 3, toggleVersion: "resumed" }) })));
    expect(screen.queryByText("Try again")).toBeNull();
    await user.click(toggle);
    expect(api.callsTo("PUT", /triggers/).at(-1)?.body).toEqual({ enabled: false, toggleVersion: "resumed" });
  });

  it("recovers a missed edit on conflict and waits for a fresh click", async () => {
    const { user, group } = await openProfile([makeTrigger({ revision: 1, toggleVersion: "old" })]);
    const edited = makeTrigger({ name: "Edited", revision: 1, toggleVersion: "new" });
    api.state = () => ({ status: 200, body: makeSnapshot({ seq: 11, triggers: [edited] }) });
    api.setTriggerEnabled = () => ({ status: 409, body: { code: "conflict", error: "Trigger changed" } });
    await user.click(within(group).getByRole("switch"));
    const current = await screen.findByRole("switch", { name: "Edited" });
    expect(screen.queryByText("Try again")).toBeNull();
    expect(api.callsTo("PUT", /triggers/)).toHaveLength(1);
    await user.click(current);
    expect(api.callsTo("PUT", /triggers/).at(-1)?.body).toEqual({ enabled: false, toggleVersion: "new" });
  });

  it("rejects a stray release and requires confirmation after cancel", async () => {
    await openProfile();
    await openRow("晨报");
    await pointerClick(button("Delete"));
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Delete" }), { detail: 1 });
    expect(api.callsTo("DELETE", /triggers/)).toHaveLength(0);
    await answer("Delete", "Cancel");
    expect(api.callsTo("DELETE", /triggers/)).toHaveLength(0);
    await pointerClick(button("Delete"));
    await answer("Delete", "Delete");
    await waitFor(() => expect(api.callsTo("DELETE", /^\/api\/triggers\/1$/)).toHaveLength(1));
  });

  it("实时更新：别处新建、改、删，这边跟着变", async () => {
    const { group } = await openProfile([]);
    act(() => ws.push(changeOf(11, "trigger.updated", { trigger: makeTrigger({ id: 7, name: "新来的" }) })));
    expect(await within(group).findByText("新来的")).toBeInTheDocument();
    act(() => ws.push(changeOf(12, "trigger.updated", { trigger: makeTrigger({ id: 7, name: "新来的", lastStatus: "failed", lastError: "x" }) })));
    expect(await within(group).findByText("Failed")).toBeInTheDocument();
    act(() => ws.push(changeOf(13, "trigger.removed", { triggerId: 7 })));
    await waitFor(() => expect(within(group).queryByText("新来的")).not.toBeInTheDocument());
  });

  it("别的项目经理的触发器不显示", async () => {
    const { group } = await openProfile([makeTrigger({ id: 9, pmId: 2, name: "别人的" })]);
    expect(within(group).queryByText("别人的")).not.toBeInTheDocument();
  });
});

describe("New trigger", () => {
  const field = (name: string) => screen.getByRole("textbox", { name });
  async function fill(name = "晨报", prompt = "整理进展") {
    const { user } = await openProfile([]);
    await user.click(button("New trigger"));
    if (name) await user.type(field("Name"), name);
    if (prompt) await user.type(field("Task"), prompt);
    return user;
  }

  async function interval(unit: string, value: string) {
    const user = await fill("巡检", "看一眼");
    await user.click(screen.getByRole("combobox", { name: "Schedule" }));
    await user.click(await screen.findByRole("option", { name: unit }));
    await user.clear(field("Every"));
    await user.type(field("Every"), value);
  }

  it("creates a daily reminder and closes the window", async () => {
    await fill();
    await pointerClick(button("Create"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(api.callsTo("POST", /^\/api\/pms\/1\/triggers$/).map((c) => c.body)).toEqual([{ name: "晨报", body: "整理进展", daily: "09:00" }]);
  });

  it("converts hours to minutes", async () => {
    await interval("Hours", "2");
    await pointerClick(button("Create"));
    await waitFor(() => expect(api.callsTo("POST", /triggers/)).toHaveLength(1));
    expect(api.callsTo("POST", /triggers/)[0]!.body).toEqual({ name: "巡检", body: "看一眼", everyMinutes: 120 });
  });

  it("requires both a name and a task", async () => {
    const user = await fill("", "");
    expect(button("Create")).toHaveAttribute("aria-disabled", "true");
    await user.type(field("Name"), "晨报");
    expect(button("Create")).toHaveAttribute("aria-disabled", "true");
    expect(screen.queryByRole("alert")).toBeNull();
    await user.type(field("Task"), "one{Enter}two");
    expect(field("Task")).toHaveValue("one\ntwo");
    expect(button("Create")).not.toHaveAttribute("aria-disabled");
  });

  it.each([
    ["名".repeat(41), "Name can be at most 40 characters"],
    ["晨【报】", "Name can't contain 【 or 】"],
  ])("rejects invalid names: %s", async (name, message) => {
    const user = await fill("", "x");
    await user.click(field("Name"));
    await user.paste(name);
    expect(screen.getByRole("alert")).toHaveTextContent(message);
    expect(button("Create")).toHaveAttribute("aria-disabled", "true");
  });

  it("rejects malformed daily times", async () => {
    const user = await fill();
    await user.clear(field("Daily at"));
    await user.type(field("Daily at"), "9点");
    expect(screen.getByRole("alert")).toHaveTextContent("HH:MM");
    expect(button("Create")).toHaveAttribute("aria-disabled", "true");
  });

  it("rejects intervals under 15 minutes", async () => {
    await interval("Minutes", "5");
    expect(screen.getByRole("alert")).toHaveTextContent("Use 15 minutes to 168 hours");
    expect(button("Create")).toHaveAttribute("aria-disabled", "true");
  });

  it("counts only active triggers toward the limit", async () => {
    const many = [
      ...Array.from({ length: 30 }, (_, i) => makeTrigger({ id: i + 1, name: `触发器${i + 1}` })),
      makeTrigger({ id: 31, name: "旧的", status: "completed", enabled: false, nextFireAt: null }),
    ];
    const { group } = await openProfile(many);
    expect(within(group).getByRole("button", { name: /^New/ })).toBeDisabled();
    act(() => ws.push(changeOf(11, "trigger.removed", { triggerId: 1 })));
    expect(button("New trigger")).toBeEnabled();
  });

  it("keeps the draft through failure and retries with the same data", async () => {
    await fill();
    const add = api.addTrigger;
    api.addTrigger = () => ({ status: 409, body: { error: "Limit reached" } });
    await pointerClick(button("Create"));
    expect(await screen.findByRole("alert")).toHaveTextContent("Limit reached");
    expect(field("Name")).toHaveValue("晨报");
    api.addTrigger = add;
    await pointerClick(button("Create"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const posts = api.callsTo("POST", /triggers/);
    expect(posts).toHaveLength(2);
    expect(posts[1]!.body).toEqual(posts[0]!.body);
    const id = posts[0]!.query.get("clientId");
    expect(id).toBeTruthy();
    expect(posts[1]!.query.get("clientId")).toBe(id);
  });

  it("keeps edits until discard is confirmed", async () => {
    await fill();
    await pointerClick(button("Close"));
    await answer("Discard", "Keep editing");
    expect(field("Name")).toHaveValue("晨报");
    await pointerClick(button("Close"));
    await answer("Discard", "Discard");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(api.callsTo("POST", /triggers/)).toHaveLength(0);
  });
});

it("shows the trigger headline in chat without the raw prefix", async () => {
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
    await act(async () => render(<App />));
    expect(await screen.findByText("晨报 定时提醒")).toBeVisible();
    expect(screen.queryByText(/【触发器/)).toBeNull();
});
