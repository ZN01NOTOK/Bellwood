import { Roles } from "./Roles.tsx";
import { Triggers } from "./Triggers.tsx";

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SETTLE_MS } from "../../limits.ts";
import { queryClient } from "../../query-client.ts";
import { pointerClick } from "../../test-pointer.ts";
import { UnsavedGuardProvider } from "../../unsaved-guard.tsx";
import { FakeApi, makeSnapshot, makeWorkerRoleDetail, makeTrigger } from "../../test-utils.ts";
import { Environment } from "./Environment.tsx";
import { Memory } from "./Memory.tsx";

const props = { rev: 0, owner: { kind: "pm", pmId: 1 } as const, bodyRef: null, readOnly: false, onBack: vi.fn(), onClose: vi.fn(), onChange: vi.fn() };
const memory = { ...props, resident: "- [rule] base", onSave: vi.fn() };
let api: FakeApi;
beforeEach(() => {
  api = new FakeApi(makeSnapshot({}));
  api.install();
});
afterEach(() => { vi.restoreAllMocks(); });
const button = (name: string) => screen.findByRole("button", { name });
const click = async (name: string) => userEvent.click(await button(name));
const change = (field: string, value: string) => fireEvent.change(screen.getByLabelText(field), { target: { value } });
const settle = () => act(() => new Promise(resolve => setTimeout(resolve, SETTLE_MS)));

it("compares contents across revisions, offline, conflicts and a matching echo", async () => {
  const view = render(<Memory {...memory} />);
  await click("MEMORY.md");
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "- [rule] mine" } });
  view.rerender(<Memory {...memory} rev={1} readOnly />);
  expect(screen.getByRole("textbox")).toHaveValue("- [rule] mine");
  expect(await button("Save")).toHaveAttribute("aria-disabled", "true");
  expect(screen.queryByText(/changed while/)).toBeNull();
  view.rerender(<Memory {...memory} resident="- [rule] theirs" />);
  expect(screen.getByText(/changed while/)).toBeVisible();
  await click("Save");
  expect(screen.getByText("Save over the newer version?")).toBeVisible();
  await settle();
  await pointerClick(screen.getAllByRole("button", { name: "Cancel" }).at(-1)!);
  view.rerender(<Memory {...memory} resident="- [rule] mine" />);
  expect(await button("Save")).toHaveAttribute("aria-disabled", "true");
  view.rerender(<Memory {...memory} resident="- [rule] later" />);
  expect(screen.getByRole("textbox")).toHaveValue("- [rule] later");
});

it("creates only a new file, saves by keyboard, undoes and deletes it", async () => {
  const put = vi.spyOn(api, "putMemoryFile");
  const remove = vi.spyOn(api, "deleteMemoryFile");
  render(<Memory {...memory} />);
  await waitFor(async () => expect(await button("New file")).toBeEnabled());
  await click("New file");
  change("Name", "notes/a.md");
  await click("Create");
  const editor = await screen.findByRole("textbox", { name: "notes/a.md" });
  expect(put).toHaveBeenCalledWith(props.owner, "notes/a.md", { content: "", createOnly: true });
  fireEvent.change(editor, { target: { value: "updated" } });
  fireEvent.keyDown(editor, { key: "s", ctrlKey: true });
  await click("Undo");
  await waitFor(() => expect(editor).toHaveValue(""));
  await click("Delete");
  await settle();
  await pointerClick(screen.getAllByRole("button", { name: "Delete" }).at(-1)!);
  await button("MEMORY.md");
  expect(remove).toHaveBeenCalledWith(props.owner, "notes/a.md");
  expect(screen.queryByText("notes/a.md")).toBeNull();
});

it("opens clean, rejects duplicate names, merges fresh entries and leaves no value in the cache", async () => {
  const existing = { key: "REGION", value: "example" };
  api.getMemoryEnv = () => ({ status: 200, body: { entries: [existing] } });
  const put = vi.spyOn(api, "putMemoryEnv");
  const view = render(<Environment {...props} />);
  await button("Show");
  expect(screen.queryByRole("alert")).toBeNull();
  expect(await button("Add")).toHaveAttribute("aria-disabled", "true");
  change("NAME", "region");
  expect(screen.getByText("region is already there")).toBeVisible();
  change("NAME", "OTHER");
  change("Value", "temporary");
  const extra = { key: "NEW", value: "external" };
  api.getMemoryEnv = () => ({ status: 200, body: { entries: [existing, extra] } });
  await click("Add");
  await waitFor(() => expect(put).toHaveBeenCalledWith(props.owner, { entries: [existing, extra, { key: "OTHER", value: "temporary" }] }));
  await userEvent.click(screen.getAllByRole("button", { name: "Show" })[0]!);
  expect(screen.getByText("example")).toBeVisible();
  view.unmount();
  expect(queryClient.getQueriesData({ queryKey: ["memory-env"] })).toEqual([]);
  render(<Environment {...props} />);
  await screen.findByText("REGION");
  expect(screen.queryByText("example")).toBeNull();
});

const failed = { status: 500, body: { code: "busy", error: "busy" } };

it("trims role names before rejecting duplicates and keeps a failed creation in the dialog", async () => {
  api.getWorkerRoles = () => ({ status: 200, body: { roles: [makeWorkerRoleDetail({ name: "builder" })] } });
  api.postWorkerRole = () => failed;
  render(<Roles {...props} projectId={1} />);
  await button("builder");
  await click("New role");
  change("Name", " builder ");
  expect(screen.getByText("builder is already there")).toBeVisible();
  change("Name", "reviewer");
  change("Use when", "reviewing");
  await click("Create");
  expect(await screen.findByRole("dialog")).toHaveTextContent(/Couldn’t create role/);
  expect(screen.getByLabelText("Name")).toHaveValue("reviewer");
});

it("archives a desktop role only after confirmation and lets a failed request be retried", async () => {
  let role = makeWorkerRoleDetail({ id: 7, name: "reviewer" });
  api.getWorkerRoles = () => ({ status: 200, body: { roles: [role] } });
  api.getWorkerRole = () => ({ status: 200, body: role });
  const archive = vi.spyOn(api, "deleteWorkerRole").mockReturnValueOnce(failed).mockImplementation(() => {
    role = { ...role, archivedAt: Date.now() };
    return { status: 200, body: { roleId: role.id, name: role.name, alreadyArchived: false } };
  });
  render(<Roles {...props} projectId={1} />);
  await click("reviewer");
  await pointerClick(await button("More"));
  await pointerClick(await screen.findByRole("menuitem", { name: "Archive" }));
  expect(await screen.findByText("Archive reviewer?")).toBeVisible();
  expect(archive).not.toHaveBeenCalled();
  await settle();
  await pointerClick(await button("Archive"));
  await screen.findByText(/Couldn’t archive role/);
  expect(archive).toHaveBeenCalledTimes(1);
  await settle();
  await pointerClick(await button("Try again"));
  await screen.findByText("Archived");
  expect(api.callsTo("DELETE", /^\/api\/projects\/1\/roles\/7$/)).toHaveLength(2);
});

it.each([true, false])("guards only the environment draft when returning to a role (parent edited %s)", async edited => {
  const role = makeWorkerRoleDetail({ name: "builder", summary: "original" });
  api.getWorkerRoles = () => ({ status: 200, body: { roles: [role] } });
  api.getWorkerRole = () => ({ status: 200, body: role });
  api.getMemoryEnv = () => ({ status: 200, body: { entries: [{ key: "REGION", value: "example" }] } });
  const put = vi.spyOn(api, "putMemoryEnv");
  render(<UnsavedGuardProvider><Roles {...props} projectId={1} /></UnsavedGuardProvider>);
  await click("builder");
  if (edited) {
    await userEvent.click(await screen.findByText("Use when"));
    change("Use when", "retained summary");
  }
  await click("Environment");
  await userEvent.click(await screen.findByText("REGION"));
  change("Value", "draft region");
  await click("Back");
  expect(screen.getAllByRole("dialog")).toHaveLength(1);
  await click("Keep editing");
  expect(screen.getByLabelText("Value")).toHaveValue("draft region");
  await click("Back");
  await click("Discard");
  expect(screen.queryByRole("dialog")).toBeNull();
  await click("Environment");
  await userEvent.click(await screen.findByText("REGION"));
  expect(screen.getByLabelText("Value")).toHaveValue("example");
  await click("Back");
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(await button("Environment")).toBeVisible();
  if (edited) expect(screen.getByLabelText("Use when")).toHaveValue("retained summary");
  expect(put).not.toHaveBeenCalled();
});

it("keeps a role draft while saving memory and a memory draft while the role is updated", async () => {
  let role = makeWorkerRoleDetail({ name: "builder", summary: "original", memory: "- [rule] base" });
  api.getWorkerRoles = () => ({ status: 200, body: { roles: [role] } });
  api.getWorkerRole = () => ({ status: 200, body: role });
  api.putWorkerRole = (_project, _id, body) => {
    role = { ...role, memory: body.text ?? role.memory, revision: role.revision + 1 };
    return { status: 200, body: { role, changed: true } };
  };
  const view = render(<Roles {...props} projectId={1} />);
  await click("builder");
  await userEvent.click(await screen.findByText("Use when"));
  change("Use when", "writing");
  await click("Memory");
  await click("MEMORY.md");
  const box = screen.getByRole("textbox");
  fireEvent.change(box, { target: { value: "- [rule] keep" } });
  role = { ...role, summary: "changed", revision: role.revision + 1 };
  view.rerender(<Roles {...props} projectId={1} rev={1} />);
  expect(box).toHaveValue("- [rule] keep");
  await click("Save");
  await button("Undo");
  await click("Back");
  await click("Back");
  expect(screen.getByRole("textbox")).toHaveValue("writing");
  expect(screen.getByText(/Use when changed/)).toBeVisible();
  await click("Environment");
  await click("Back");
  expect(screen.getByRole("textbox")).toHaveValue("writing");
});

it("shows trigger validation and request failures inside the form and preserves the task across disconnect", async () => {
  api.addTrigger = () => failed;
  const page = <Triggers {...props} pmId={1} triggers={[]} />;
  const view = render(page);
  await click("New trigger");
  change("Name", "check");
  change("Task", "check logs");
  change("Daily at", "30:00");
  expect(screen.getByRole("dialog")).toHaveTextContent("Use HH:MM");
  change("Daily at", "09:00");
  await click("Create");
  await screen.findByText(/Couldn’t confirm trigger creation/);
  expect(screen.getByRole("dialog")).toHaveTextContent("Couldn’t confirm trigger creation");
  view.rerender(<Triggers {...props} readOnly pmId={1} triggers={[]} />);
  expect(await button("Create")).toHaveAttribute("aria-disabled", "true");
  expect(screen.getByLabelText("Task")).toHaveValue("check logs");
});

it("shows event details in read-only mode without interpreting the command or exposing a check", async () => {
  const trigger = makeTrigger({
    name: "Follow up", revision: 2, enabled: false, status: "failed",
    event: { kind: "report", role: "builder", status: "gave_up", groupId: 7, nth: 4, hasCheck: true },
    lastError: "![private-check](https://example.invalid/image)", lastStatus: "failed", lastFireAt: 5000,
  });
  const view = render(<Triggers {...props} readOnly pmId={1} triggers={[trigger]} />);
  expect(screen.getByText("Worker report (failed)")).toBeVisible();
  expect(screen.getByRole("switch")).toBeDisabled();
  await userEvent.click(screen.getByText(trigger.name));
  expect(view.container.innerHTML).not.toMatch(/private-check|Next run|Schedule|Command|Paused/);
  for (const text of ["Worker report", "builder", "Gave up", "#7", "Report 4 per Worker", "Script check", "Separate PM message", "Last run", "Last result"]) {
    expect(screen.getByText(text)).toBeVisible();
  }
  expect(screen.getByText("Event trigger error")).toBeVisible();
  expect(view.container.querySelector("img, a")).toBeNull();
  expect(await button("Delete")).toHaveAttribute("aria-disabled", "true");
});

it.each([
  ["worker-brief", "Worker brief", "With the first brief"],
  ["report", "Worker report", "With the report"],
  ["turn-failed", "Turn failure", "With the failure notice"],
  ["review-result", "Review result", "With the result"],
  ["before-worker-start", "Before dispatch", "Ask PM before dispatch"],
] as const)("identifies %s in the list and details", async (kind, source, delivery) => {
  const trigger = makeTrigger({ name: "Reminder", command: `[event: ${kind}]`, event: { kind }, body: "" });
  render(<Triggers {...props} pmId={1} triggers={[trigger]} />);
  expect(screen.getByText(source)).toBeVisible();
  await userEvent.click(screen.getByText(trigger.name));
  expect(screen.getByText(source)).toBeVisible();
  expect(screen.getByText(delivery)).toBeVisible();
  expect(screen.getByText("No runs yet")).toBeVisible();
  expect(screen.queryByText(/Command|Schedule|Next run|\[event:|Task/)).toBeNull();
});

it("retries only the same event revision and confirms a failed deletion again", async () => {
  const trigger = makeTrigger({ id: 97, revision: 4, event: { kind: "turn-failed", wake: true } });
  const toggle = vi.spyOn(api, "setTriggerEnabled").mockReturnValueOnce(failed).mockReturnValueOnce(failed);
  const remove = vi.spyOn(api, "removeTrigger").mockReturnValueOnce(failed);
  const page = (revision: number) => <Triggers {...props} pmId={1} triggers={[{ ...trigger, revision }]} />;
  const view = render(page(4));
  await userEvent.click(screen.getByRole("switch"));
  await button("Try again");
  await settle();
  await pointerClick(await button("Try again"));
  expect(toggle.mock.calls).toEqual([[97, false], [97, false]]);
  await button("Try again");
  view.rerender(page(5));
  expect(screen.queryByText("Try again")).toBeNull();
  await userEvent.click(screen.getByText(trigger.name));
  expect(screen.getByText("Separate PM message")).toBeVisible();
  await click("Delete");
  await settle();
  await pointerClick(screen.getAllByRole("button", { name: "Delete" }).at(-1)!);
  await button("Try again");
  await settle();
  await pointerClick(await button("Try again"));
  expect(remove.mock.calls).toEqual([[97], [97]]);
});

it("pauses and deletes a trigger by id", async () => {
  const pause = vi.spyOn(api, "setTriggerEnabled");
  const remove = vi.spyOn(api, "removeTrigger");
  render(<Triggers {...props} pmId={1} triggers={[makeTrigger({ id: 91, name: "check" })]} />);
  await userEvent.click(screen.getByRole("switch"));
  expect(pause).toHaveBeenCalledWith(91, false);
  await userEvent.click(await screen.findByText("check"));
  await click("Delete");
  await settle();
  await pointerClick(screen.getAllByRole("button", { name: "Delete" }).at(-1)!);
  expect(remove).toHaveBeenCalledWith(91);
});

it("keeps failed file creation editable, checks names and retries without overwriting", async () => {
  const put = vi.spyOn(api, "putMemoryFile").mockReturnValueOnce(failed);
  api.getMemoryTree = () => ({ status: 200, body: { items: [{ path: "old.md", bytes: 2, isDir: false }], totalBytes: 2 } });
  render(<Memory {...memory} />);
  await button("old.md");
  await click("New file");
  change("Name", "old.md");
  expect(await button("Create")).toHaveAttribute("aria-disabled", "true");
  change("Name", "new.md");
  await click("Create");
  await screen.findByText(/Couldn’t create file/);
  expect(screen.getByLabelText("Name")).toHaveValue("new.md");
  await click("Create");
  await screen.findByRole("textbox", { name: "new.md" });
  expect(put.mock.calls[1]).toEqual(put.mock.calls[0]);
});

it("checks memory lines, requires confirmation and enforces a byte limit", async () => {
  const onSave = vi.fn();
  render(<Memory {...memory} onSave={onSave} />);
  await click("MEMORY.md");
  const editor = screen.getByRole("textbox");
  fireEvent.change(editor, { target: { value: "界".repeat(11000) } });
  expect(screen.getByText(/exceeds 32 KB/)).toBeVisible();
  expect(await button("Save")).toHaveAttribute("aria-disabled", "true");
  fireEvent.change(editor, { target: { value: "one\ntwo" } });
  await button("Show");
  await settle();
  await pointerClick(await button("Show"));
  expect(editor).toHaveProperty("selectionStart", 0);
  await pointerClick(await button("Show"));
  expect(editor).toHaveProperty("selectionStart", 4);
  await click("Save");
  await settle();
  await pointerClick(await button("Save anyway"));
  expect(onSave).toHaveBeenCalledWith("one\ntwo");
});

it("redacts a failed environment update and removes only the selected variable on retry", async () => {
  const entry = { key: "NAME_A", value: "placeholder" };
  const keep = { key: "NAME_B", value: "" };
  api.getMemoryEnv = () => ({ status: 200, body: { entries: [entry, keep] } });
  const put = vi.spyOn(api, "putMemoryEnv").mockReturnValueOnce({ status: 400, body: { error: entry.value } });
  render(<Environment {...props} />);
  await userEvent.click(await screen.findByText(entry.key));
  await click("Remove");
  expect(await screen.findByRole("alert")).not.toHaveTextContent(entry.value);
  expect(screen.getByLabelText("Value")).toHaveValue(entry.value);
  await click("Remove");
  expect(put).toHaveBeenLastCalledWith(props.owner, { entries: [keep] });
  expect(put).toHaveBeenCalledTimes(2);
});

it("keeps the add fields in the scrolling Environment list after the last variable", async () => {
  const entries = Array.from({ length: 16 }, (_, index) => ({ key: "ITEM_" + index, value: "" }));
  api.getMemoryEnv = () => ({ status: 200, body: { entries } });
  const bodyRef = { current: null as HTMLDivElement | null };
  render(<Environment {...props} bodyRef={bodyRef} />);
  const last = await screen.findByText("ITEM_15");
  const field = screen.getByLabelText("NAME");
  expect(bodyRef.current).toContainElement(last);
  expect(bodyRef.current).toContainElement(field);
  expect(bodyRef.current).toContainElement(screen.getByLabelText("Value"));
  expect(bodyRef.current).toContainElement(await button("Add"));
  expect(last.compareDocumentPosition(field) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});
