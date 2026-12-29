import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { ComponentProps } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { ApiError, createClient } from "../../../client.ts";
import { readonlyFallbackNoticeOf, workerMenuFactsOf } from "../../../components/WorkerDetail.tsx";
import { DeviceScope } from "../../../device-scope.tsx";
import { queryClient } from "../../../query-client.ts";
import { makeSession, makeSnapshot } from "../../../test-utils.ts";
import { liveOf, memberOf } from "../../../test-work-window.ts";
import { UnsavedGuardProvider } from "../../../unsaved-guard.tsx";
import type { WorkerSubject } from "./subject.ts";
import { WorkerPane } from "./WorkerPane.tsx";
import type { ChatNotice } from "../../chat/index.tsx";

const fallback = { mode: "fallback", reason: "probe_failed", label: "ProcessContainer unsupported" } as const;
const worker: WorkerSubject = {
  key: "local:99", conversationId: 99, pmId: 1, kind: "worker", title: "Compare retry delays", workerId: 22,
  state: "working", isEnded: false, isRunning: true, session: makeSession({ conversationId: 99, activity: "working" }),
  role: "researcher r3",
  facts: { model: "Opus High", duration: { startedAt: 0, endedAt: 26 * 60_000 }, branch: "research/retry-delays", readonly: true },
};
const side: WorkerSubject = { ...worker, kind: "side-chat", title: "Questions", workerId: null, role: null, state: null };
const timeout = new ApiError(0, { code: "timeout", text: "No reply", raw: "" });
const button = (name: string) => screen.getByRole("button", { name });
const item = (name: string) => screen.findByRole("menuitem", { name });

afterEach(() => {
  cleanup();
  queryClient.clear();
  vi.restoreAllMocks();
});

function show(subject: WorkerSubject, locked = false) {
  const user = userEvent.setup();
  const client = createClient(null);
  const rename = vi.spyOn(client, "renameSideChat").mockImplementation(async (conversationId, title) => ({ conversationId, title }));
  const end = vi.spyOn(client, "postEndWorker").mockResolvedValue(undefined);
  const chats = [99, 100].map(id => liveOf(memberOf(id), { id: 1, name: "Project" }, {
    workerKind: "side_chat", conversationId: id, title: id === 99 ? "Questions" : "Refunds",
  }));
  const actions = {
    onStop: vi.fn((_id: number) => Promise.resolve()), onOpenWorker: vi.fn(),
    sideChats: { chats, title: { current: null }, start: vi.fn(), blocked: null, finished: vi.fn() },
  };
  const chat = vi.fn((notice: ChatNotice | null) => notice?.text ?? "Conversation");
  const draw = (over: Partial<ComponentProps<typeof WorkerPane>>) => (
    <DeviceScope client={client} server={makeSnapshot().server}>
      <UnsavedGuardProvider>
        <WorkerPane subject={subject} ready locked={locked} computer="Tokyo" chat={chat} retryRecords={null} {...actions} {...over} />
      </UnsavedGuardProvider>
    </DeviceScope>
  );
  const page = render(draw({}));
  const more = async (name: string) => {
    await user.click(button("More"));
    await user.click(await item(name));
  };
  return { ...actions, user, rename, end, more, notice: () => chat.mock.calls.at(-1)![0]!, change: (over: Partial<ComponentProps<typeof WorkerPane>>) => page.rerender(draw(over)) };
}

it("keeps ordinary Workers out of Rename and shows facts above the actions", async () => {
  const { user } = show(worker);
  expect(screen.getByRole("region", { name: "#22 Compare retry delays" })).toBeInTheDocument();
  await user.click(button("More"));
  const menu = await screen.findByRole("menu");
  expect(within(menu).getAllByRole("menuitem").map(row => row.textContent)).toEqual(["Stop", "End"]);
  for (const value of ["researcher r3", "Opus High", "26m", "research/retry-delays", "Read-only"]) expect(screen.getByText(value)).toBeInTheDocument();
  expect(screen.queryByText("Isolation")).toBeNull();
  expect(screen.getByRole("dialog")).toHaveFocus();
  await user.keyboard("{ArrowDown}");
  expect(await item("Stop")).toHaveFocus();
});

it.each(["main", "worktree"] as const)("shows the fallback for a read-only %s", async workspace => {
  const isolation = readonlyFallbackNoticeOf(fallback, workspace)!;
  const { user } = show({ ...worker, facts: { ...worker.facts, isolation } });
  await user.click(button("More"));
  expect(screen.getByText(/ProcessContainer unsupported/)).toBeInTheDocument();
  expect(screen.getByText("Access")).toBeInTheDocument();
  expect(screen.getByText("Conversation")).toBeInTheDocument();
});

it("omits isolation without fallback, workspace or read-only access", () => {
  expect(readonlyFallbackNoticeOf(undefined, "worktree")).toBeNull();
  expect(readonlyFallbackNoticeOf(fallback, undefined)).toBeNull();
  const facts = workerMenuFactsOf({ worker: undefined, session: null, createdAt: null, endedAt: null, branch: null, catalog: null,
    readonly: false, isolation: readonlyFallbackNoticeOf(fallback, "main") });
  expect(facts.isolation).toBeUndefined();
  expect(facts.readonly).toBeUndefined();
});

it("keeps a failed rename editable, asks before discarding, and retries the trimmed name", async () => {
  const { user, rename, more } = show(side);
  rename.mockRejectedValueOnce(timeout);
  await more("Rename");
  const dialog = within(await screen.findByRole("dialog", { name: "Rename side chat" }));
  const name = dialog.getByRole("textbox", { name: "Name" });
  expect(name).toHaveValue("Questions");
  await user.clear(name);
  await user.type(name, "   ");
  await user.click(dialog.getByRole("button", { name: "Save" }));
  expect(rename).not.toHaveBeenCalled();
  await user.type(name, "Rate limits");
  await user.click(dialog.getByRole("button", { name: "Save" }));
  expect(await dialog.findByText("Not saved, Tokyo didn’t answer")).toBeInTheDocument();
  await user.click(dialog.getByRole("button", { name: "Close" }));
  await user.click(await screen.findByRole("button", { name: "Keep editing" }));
  expect(name).toHaveValue("   Rate limits");
  await user.click(dialog.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(rename.mock.calls).toEqual([[99, "Rate limits"], [99, "Rate limits"]]);
});

it("retains the title trigger when another side chat is picked and blocks creation at the limit", async () => {
  const { user, change, onOpenWorker, sideChats } = show(side);
  const trigger = button("Questions");
  await user.click(trigger);
  await user.click(await screen.findByText("Refunds"));
  expect(onOpenWorker).toHaveBeenCalledWith(100);
  change({ subject: { ...side, key: "local:100", conversationId: 100, title: "Refunds" }, sideChats: { ...sideChats, blocked: "Full" } });
  expect(button("Refunds")).toBe(trigger);
  await user.click(trigger);
  expect(await screen.findByText("New side chat")).toBeInTheDocument();
  expect(screen.getByText("New side chat").closest('[role="menuitem"]')).toHaveAttribute("aria-disabled", "true");
  expect(sideChats.start).not.toHaveBeenCalled();
});

it("only offers Details while offline", async () => {
  const { user } = show(side, true);
  await user.click(button("More"));
  expect(await screen.findByRole("dialog")).toBeVisible();
  expect(screen.queryAllByRole("menuitem")).toHaveLength(0);
});

it("passes each failed stop to the chat with a fresh id and a dismiss action", async () => {
  const { more, notice, onStop } = show(worker);
  onStop.mockRejectedValue(timeout);
  await more("Stop");
  await screen.findByText("Couldn’t stop it");
  const first = notice();
  await act(async () => first.action!.run());
  await waitFor(() => expect(notice()?.id).toBeDefined());
  expect(notice().id).not.toBe(first.id);
  expect(onStop.mock.calls).toEqual([[99], [99]]);
  act(() => notice().onDismiss());
  expect(screen.getByText("Conversation")).toBeInTheDocument();
});

it.each([worker, side])("retries ending a $kind and only leaves a closed side chat", async subject => {
  const { more, end, notice, sideChats } = show(subject);
  const isSide = subject.kind === "side-chat";
  end.mockRejectedValueOnce(timeout);
  await more(isSide ? "Close without sending" : "End");
  await screen.findByText(isSide ? "Couldn’t close it" : "Couldn’t end it");
  expect(sideChats.finished).not.toHaveBeenCalled();
  await act(async () => notice().action!.run());
  await waitFor(() => expect(end).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(queryClient.isMutating()).toBe(0));
  expect(sideChats.finished).toHaveBeenCalledTimes(isSide ? 1 : 0);
});

it("does not navigate on a late close after changing conversations", async () => {
  const { more, end, change, sideChats } = show(side);
  let resolve!: () => void;
  const late = new Promise<void>(done => { resolve = done; });
  end.mockReturnValueOnce(late);
  await more("Close without sending");
  await waitFor(() => expect(end).toHaveBeenCalledWith(99));
  change({ subject: { ...side, key: "local:100", conversationId: 100, title: "Refunds" } });
  await act(async () => resolve());
  expect(button("Refunds")).toBeInTheDocument();
  expect(sideChats.finished).toHaveBeenCalledWith(99);
});

it("opens a new side chat from a live title and keeps draft actions read-only", async () => {
  const { user, sideChats, change } = show(side);
  await user.click(button("Questions"));
  await user.click(await item("New side chat"));
  expect(sideChats.start).toHaveBeenCalledOnce();
  change({ subject: { ...side, key: "draft", kind: "draft", conversationId: null, title: "Side chat", session: null, isRunning: false } });
  await user.click(button("More"));
  expect(await screen.findByRole("dialog")).toBeVisible();
  expect(screen.queryAllByRole("menuitem")).toHaveLength(0);
});

it("does not carry a side chat menu or rename action over to an ended Worker", async () => {
  const { user, change } = show(side);
  await user.click(button("More"));
  expect(await item("Rename")).toBeInTheDocument();
  change({ subject: { ...worker, key: "local:101", conversationId: 101, isEnded: true } });
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  await user.click(button("More"));
  expect(await screen.findByRole("dialog")).toBeVisible();
  expect(screen.queryAllByRole("menuitem")).toHaveLength(0);
});
