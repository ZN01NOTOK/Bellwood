import { QueryClient } from "@tanstack/react-query";
import { ApiError } from "./client.ts";
import { completedWorkKey } from "./query-client.ts";
import { act, renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { ShellModel } from "./components/WorkPanelShell.tsx";
import { revokeReadScope } from "./read-scope.ts";
import { parseBriefingLink } from "./router-stream.ts";
import { initialState, reducer } from "./state.ts";
import { makeConversation, makeProject, makeSnapshot } from "./test-utils.ts";
import { UnsavedGuardProvider, useRegisterUnsaved, type DiscardQuestion } from "./unsaved-guard.tsx";
import { useDraftStore, useStagingStore } from "./upload.ts";
import type { SideChatStart } from "./use-side-chat.ts";
import { useWorkReference } from "./use-work-reference.ts";
import { desktopBriefingLink, resolveReference, type ReferenceRequest } from "./work-reference.ts";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

const source = { device: "", deviceId: "self-id", pmId: 1, projectId: 1, pmCreatedAt: 1000 };
const ref = { source, kind: "worker", id: 19 } as const;
function worker(id: number, workerId: number) {
  return { conversation: makeConversation({ id, kind: "worker", projectId: 1 }), workerId, messages: [], hasMore: false };
}
function device(key: string) {
  const snapshot = makeSnapshot({ projects: [makeProject({ conversationId: 1 })] });
  const state = reducer(initialState, { type: "loaded", snapshot });
  state.connection = "open";
  state.groupsEnabled = true;
  state.conversations[19] = worker(19, 17);
  return { key, state, status: "online", lookupReference: vi.fn(), client: { fetchWorkPage: vi.fn() } };
}
function setup() {
  const local = device("");
  const remote = device("peer");
  const devices = [local, remote];
  const model = { qc: new QueryClient(), navigation: { nav: { pageId: "here" } }, fleet: { devices, selfId: "self-id", hub: (key: string) => devices.find(d => d.key === key) ?? local } } as unknown as ShellModel;
  const resolve = async (target: ReferenceRequest) => (await resolveReference(model, target, new AbortController().signal))?.(model);
  return { model, resolve, local, remote };
}

it("keeps mobile and non-worker links unchanged and separates desktop namespaces", () => {
  expect(parseBriefingLink("worker:19")).toEqual(parseBriefingLink("#/w/19"));
  expect(desktopBriefingLink("Worker:19")).toEqual({ kind: "worker", id: 19 });
  expect(desktopBriefingLink("#/d/peer/w/19")).toEqual({ kind: "workerConversation", deviceKey: "peer", id: 19 });
  for (const target of ["conversation:8", "#/c/8", "https://example.org", "http://example.org"]) {
    expect(desktopBriefingLink(target)).toEqual(parseBriefingLink(target));
  }
  for (const target of ["worker:0", "worker:99999999999999999"]) expect(desktopBriefingLink(target).kind).toBe("plain");
});

it("never falls back to the same conversation number or the browser computer", async () => {
  const { resolve, local, remote } = setup();
  await expect(resolve(ref)).resolves.toBeUndefined();
  local.state.conversations[90] = worker(90, 19);
  remote.state.conversations[80] = worker(80, 19);
  await expect(resolve(ref)).resolves.toMatchObject({ device: "", conversationId: 90 });
  await expect(resolve({ ...ref, source: { ...source, device: "peer", deviceId: "peer" } })).resolves.toMatchObject({ device: "peer", conversationId: 80 });
  const hash = { ...ref, kind: "workerConversation" } as const;
  await expect(resolve(hash)).resolves.toMatchObject({ conversationId: 19 });
  await expect(resolve({ ...hash, deviceKey: "peer", id: 80 })).resolves.toMatchObject({ device: "peer", conversationId: 80 });
  await expect(resolve({ ...hash, deviceKey: "gone" })).resolves.toBeUndefined();
  local.state.conversations[90]!.workerKind = "side_chat";
  await expect(resolve(ref)).resolves.toBeUndefined();
  local.state.conversations[90] = worker(90, 19);
  local.state.conversations[90]!.conversation.purgedAt = 1234;
  await expect(resolve(ref)).resolves.toBeUndefined();
  local.state.pms[0]!.createdAt++;
  await expect(resolve(hash)).resolves.toBeUndefined();
  await expect(resolve({ ...hash, source: { device: "", pmId: 1, projectId: 1, conversationId: 1, createdAt: 1000 } })).resolves.toBeUndefined();
});

it("checks the group, section, project and revision before committing", async () => {
  const { local, model, resolve } = setup();
  const group = { ...ref, kind: "group", id: 12 } as const;
  const first = { kind: "members", group: { id: 12 }, section: "active", pmId: 1 };
  for (const bad of [{ group: { id: 11 } }, { section: "history" }, { pmId: 2 }]) {
    local.client.fetchWorkPage.mockResolvedValueOnce({ ...first, ...bad });
    await expect(resolve(group)).resolves.toBeUndefined();
  }
  local.client.fetchWorkPage.mockResolvedValue(first);
  const check = await resolveReference(model, group, new AbortController().signal);
  expect(check?.(model)).toMatchObject({ first, conversationId: 1 });
  local.state.workRevision = { 1: 100 };
  expect(check?.(model)).toBeUndefined();
});

it("coalesces repeated presses and ignores late replies and other visits at the same address", async () => {
  const { local, model } = setup();
  const commit = vi.fn();
  const pending = deferred();
  local.lookupReference.mockReturnValue(pending.promise);
  const { result, rerender } = renderHook(() => useWorkReference(model, commit));
  await act(async () => { result.current.open(ref); result.current.open(ref); });
  expect(local.lookupReference).toHaveBeenCalledTimes(1);
  await act(async () => result.current.open({ ...ref, id: 17 }));
  expect(commit).toHaveBeenCalledWith({ kind: "worker", device: "", conversationId: 19 });
  local.state.conversations[90] = worker(90, 19);
  await act(async () => pending.resolve());
  expect(commit).toHaveBeenCalledTimes(1);
  const later = deferred();
  local.lookupReference.mockReturnValue(later.promise);
  act(() => result.current.open({ ...ref, id: 21 }));
  model.navigation.nav = { ...model.navigation.nav, pageId: "other" };
  rerender();
  local.state.conversations[91] = worker(91, 21);
  await act(async () => later.resolve());
  expect(commit).toHaveBeenCalledTimes(1);
});

it("asks only after lookup and rechecks access on discard", async () => {
  const { local, model } = setup();
  const commit = vi.fn();
  let question!: DiscardQuestion;
  const { result } = renderHook(() => {
    useRegisterUnsaved(true);
    return useWorkReference(model, commit);
  }, { wrapper: ({ children }) => <UnsavedGuardProvider confirm={q => { question = q; return null; }}>{children}</UnsavedGuardProvider> });
  await act(async () => result.current.open(ref));
  expect(question.open).toBe(false);
  expect(result.current.notice?.text).toBe("Worker unavailable");
  local.state.conversations[90] = worker(90, 19);
  await act(async () => result.current.open(ref));
  expect(question.open).toBe(true);
  act(() => question.onKeep());
  expect(commit).not.toHaveBeenCalled();
  await act(async () => result.current.open(ref));
  revokeReadScope({ kind: "conversation", device: "", pmId: 1, conversationId: 90 });
  act(() => question.onDiscard());
  expect(commit).not.toHaveBeenCalled();
  await act(async () => result.current.open(ref));
  act(() => question.onDiscard());
  expect(commit).toHaveBeenCalledTimes(1);
});

it("protects side chat text and files while checking, keeping and confirming with the keyboard", async () => {
  const { local, model } = setup();
  const staged = { file: new File(["sample"], "sample.txt") };
  const draft = { text: { get: () => "notes" }, staging: { files: [staged] }, draft: {} } as unknown as import("./use-side-chat.ts").SideChatStart;
  const commit = vi.fn();
  let question!: DiscardQuestion;
  const { result } = renderHook(() => useWorkReference(model, commit, draft), {
    wrapper: ({ children }) => <UnsavedGuardProvider confirm={q => { question = q; return null; }}>{children}</UnsavedGuardProvider>,
  });
  const pending = deferred();
  local.lookupReference.mockReturnValue(pending.promise);
  await act(async () => result.current.open(ref));
  expect(question.open).toBe(false);
  local.state.conversations[90] = worker(90, 19);
  await act(async () => pending.resolve());
  expect(question.open).toBe(true);
  act(() => question.onKeep());
  expect(draft.text.get()).toBe("notes");
  expect(draft.staging.files[0]).toBe(staged);
  expect(commit).not.toHaveBeenCalled();
  await act(async () => result.current.open(ref));
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
  act(() => question.onDiscard());
  expect(commit).toHaveBeenCalledExactlyOnceWith({ kind: "worker", device: "", conversationId: 90 });
});

function emptySideChat() {
  const { local, model } = setup();
  const { result } = renderHook(() => ({ store: useStagingStore<string>(), texts: useDraftStore<string>(false) }));
  const { store, texts } = result.current;
  const start = (): SideChatStart => ({
    draft: { deviceKey: "", pmId: 1, pmConversationId: 1, returnTarget: { kind: "conversation" } },
    text: texts.of("side"), staging: store.of("side"), submit: vi.fn(), busy: false, error: "", failure: null,
  });
  const commit = vi.fn(() => store.retain(key => key !== "side"));
  let question!: DiscardQuestion;
  const hook = renderHook((start: SideChatStart) => useWorkReference(model, commit, start), {
    initialProps: start(),
    wrapper: ({ children }) => <UnsavedGuardProvider confirm={q => { question = q; return null; }}>{children}</UnsavedGuardProvider>,
  });
  const read = (key = "side") => {
    const pending = deferred();
    const file = new File(["data"], "inside.txt");
    store.of(key).add(pending.promise.then(() => ({ files: [file], skipped: [] })));
    return pending.resolve;
  };
  return { local, store, commit, hook, start, read, question: () => question };
}

it("checks the current folder read after lookup and protects its files after keeping the draft", async () => {
  const { local, store, hook, read, question, commit } = emptySideChat();
  const lookup = deferred();
  local.lookupReference.mockReturnValue(lookup.promise);
  act(() => hook.result.current.open(ref));
  const finish = read();
  expect(question().open).toBe(false);
  local.state.conversations[90] = worker(90, 19);
  await act(async () => lookup.resolve());
  expect(question().open).toBe(true);
  act(() => question().onKeep());
  await act(async () => finish());
  expect(store.of("side").files[0]?.file.name).toBe("inside.txt");
  await act(async () => hook.result.current.open(ref));
  expect(question().open).toBe(true);
  expect(commit).not.toHaveBeenCalled();
});

it("ignores missing targets and isolates a replacement draft from a discarded folder", async () => {
  const { store, hook, start, read, question, commit } = emptySideChat();
  const finish = read();
  const other = read("other");
  await act(async () => hook.result.current.open(ref));
  expect(hook.result.current.notice?.text).toBe("Worker unavailable");
  expect(question().open).toBe(false);
  const valid = { ...ref, id: 17 };
  await act(async () => hook.result.current.open(valid));
  expect(question().open).toBe(true);
  act(() => question().onDiscard());
  expect(commit).toHaveBeenCalledOnce();
  hook.rerender(start());
  await act(async () => finish());
  expect(store.of("side").files).toEqual([]);
  await act(async () => hook.result.current.open(valid));
  expect(question().open).toBe(false);
  expect(commit).toHaveBeenCalledTimes(2);
  await act(async () => other());
  expect(store.of("other").files[0]?.file.name).toBe("inside.txt");
});

it("drops a late lookup after replacing the draft at the same address", async () => {
  const { local, hook, start, read, question, commit } = emptySideChat();
  const lookup = deferred();
  local.lookupReference.mockReturnValue(lookup.promise);
  act(() => hook.result.current.open(ref));
  hook.rerender(start());
  const finish = read();
  local.state.conversations[90] = worker(90, 19);
  await act(async () => lookup.resolve());
  expect(question().open).toBe(false);
  expect(commit).not.toHaveBeenCalled();
  await act(async () => finish());
});

it.each(["settings", "menu", "offline", "restart", "close"])("drops a pending lookup on %s", async reason => {
  const { local, model } = setup();
  const commit = vi.fn();
  const pending = deferred();
  local.lookupReference.mockReturnValue(pending.promise);
  const hook = renderHook((panel: string) => useWorkReference(model, commit, null, panel), { initialProps: "work" });
  act(() => hook.result.current.open(ref));
  expect(local.lookupReference).toHaveBeenCalledOnce();
  if (reason === "menu") {
    const button = document.createElement("button");
    button.setAttribute("aria-haspopup", "menu");
    document.body.append(button);
    act(() => button.click());
    button.remove();
  } else if (reason === "settings") {
    model.navigation.nav = { ...model.navigation.nav, settings: {} };
    hook.rerender("work");
  } else if (reason === "offline") local.status = "offline";
  else if (reason === "restart") local.state.snapshotRev++;
  else hook.rerender("closed");
  local.state.conversations[90] = worker(90, 19);
  await act(async () => pending.resolve());
  expect(commit).not.toHaveBeenCalled();
});

it("retries a failed group read, keeping an old or offline computer out of the lookup", async () => {
  const { model, remote, resolve } = setup();
  const group = { ...ref, source: { ...source, device: "peer", deviceId: "peer" }, kind: "group", id: 12 } as const;
  const fetch = remote.client.fetchWorkPage;
  const first = { kind: "members", group: { id: 12 }, section: "active", pmId: 1 };
  fetch.mockRejectedValueOnce(new Error("timeout")).mockResolvedValueOnce(first);
  const commit = vi.fn();
  const { result } = renderHook(() => useWorkReference(model, commit));
  await act(async () => result.current.open(group));
  expect(result.current.notice?.text).toBe("Task group unavailable");
  await act(async () => result.current.open(group));
  expect(commit).toHaveBeenCalledWith(expect.objectContaining({ device: "peer", first }));
  remote.state.groupsEnabled = false;
  await expect(resolve(group)).resolves.toBeUndefined();
  remote.state.groupsEnabled = true;
  remote.status = "offline";
  await expect(resolve(group)).resolves.toBeUndefined();
  expect(fetch).toHaveBeenCalledTimes(2);
});

it("clears only the refused project's completed feed when opening a group reference", async () => {
  const { model, local, resolve } = setup();
  const group = { ...ref, kind: "group", id: 12 } as const;
  const key = completedWorkKey("", 1);
  const neighbour = completedWorkKey("", 2);
  model.qc.setQueryData(key, ["private"]);
  model.qc.setQueryData(neighbour, ["other"]);
  for (const status of [501, 403]) {
    local.client.fetchWorkPage.mockRejectedValueOnce(new ApiError(status, { code: null, raw: "", text: "Unavailable" }));
    await expect(resolve(group)).resolves.toBeUndefined();
    expect(model.qc.getQueryData(key)).toEqual(status === 403 ? undefined : ["private"]);
    expect(model.qc.getQueryData(neighbour)).toEqual(["other"]);
  }
  model.qc.clear();
});
