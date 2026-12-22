import { QueryClient, QueryClientProvider, type QueryKey } from "@tanstack/react-query";
import { act, render, renderHook, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { serverInfoFor, type MemoryOwner, type WorkerRoleId } from "../shared/index.ts";
import { capabilitiesQueryKey, useCapabilitiesView, useCapabilityEditor } from "./capabilities-model.ts";
import { localClient } from "./client.ts";
import { MemoryEnvEditor } from "./components/MemoryEnvEditor.tsx";
import { MemoryEditor } from "./components/MemoryEditor.tsx";
import { WorkerRolesRow } from "./components/WorkerRolesRow.tsx";
import { useReadMutation } from "./data-view.ts";
import { DeviceScope } from "./device-scope.tsx";
import { LOCAL_DEVICE } from "./devices.ts";
import { memoryFileQueryKey, memoryTreeQueryKey } from "./memory-model.ts";
import { personaQueryKey, useAgentEditor, useAliveRef, usePersona, usePersonaText } from "./pm-persona.ts";
import { PROVIDERS_QUERY_KEY } from "./provider-auth-flow.ts";
import { manageReads } from "./read-cache.ts";
import { revokeReadScope, type ReadScope } from "./read-scope.ts";
import { useProvidersSetting } from "./settings-model.ts";
import { FakeApi, makePersonaView, makeSnapshot, makeWorkerRoleDetail, makeWorkerRoleView } from "./test-utils.ts";
import { UnsavedGuardProvider } from "./unsaved-guard.tsx";
import { memoryEnvQueryKey, workerRoleDetailQueryKey } from "./worker-roles-model.ts";

type Reply = { status: number; body?: unknown };

const DENIED: Reply = { status: 403, body: { code: "denied", error: "no" } };
const PM: MemoryOwner = { kind: "pm", pmId: 1 };
const project = (id: number): ReadScope => ({ kind: "project", device: LOCAL_DEVICE, pmId: id, projectIds: [id], conversationIds: [], cards: [] });

let api: FakeApi;
let qc: QueryClient;
let stop: () => void;

beforeEach(() => {
  api = new FakeApi(makeSnapshot({}));
  api.install();
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  stop = manageReads(qc);
});

afterEach(() => {
  stop();
  qc.clear();
  vi.unstubAllGlobals();
});

function Page({ children }: { children: ReactNode }) {
  return (
    <QueryClientProvider client={qc}>
      <DeviceScope client={localClient} server={serverInfoFor("linux")}>
        <UnsavedGuardProvider>{children}</UnsavedGuardProvider>
      </DeviceScope>
    </QueryClientProvider>
  );
}

/** A reply the test sends when it chooses to. */
function held() {
  let send: ((reply: Reply) => void) | undefined;
  return {
    reply: () => new Promise<Reply>((resolve) => (send = resolve)),
    sent: () => waitFor(() => expect(send).toBeDefined()),
    answer: async (reply: Reply) => {
      await act(async () => {
        send!(reply);
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
    },
  };
}

const reread = (queryKey: QueryKey) => act(() => qc.refetchQueries({ queryKey, exact: true }));
const heldVariables = (text: string) => qc.getMutationCache().getAll().filter((m) => JSON.stringify(m.state.variables ?? null).includes(text)).length;

describe("environment editor", () => {
  const key = memoryEnvQueryKey(null, PM);
  const env = (value: string): Reply => ({ status: 200, body: { entries: [{ key: "NAME", value }] } });
  const value = () => screen.findByLabelText<HTMLInputElement>("Value for NAME");

  async function saving(owner = PM) {
    const user = userEvent.setup();
    const put = held();
    const onSaved = vi.fn();
    api.getMemoryEnv = () => env("old");
    api.putMemoryEnv = put.reply;
    render(<Page><MemoryEnvEditor owner={owner} readOnly={false} onSaved={onSaved} /></Page>);
    await user.type(await value(), "-typed");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await put.sent();
    expect(heldVariables("old-typed")).toBe(1);
    return { user, put, onSaved };
  }

  it("shows nothing of an earlier save, draft or value once reading was refused, until a new read is allowed", async () => {
    const { user, put, onSaved } = await saving();
    api.getMemoryEnv = () => DENIED;
    await reread(key);
    expect(qc.getQueryData(key)).toBeUndefined();
    expect(heldVariables("old-typed")).toBe(0);

    await put.answer(env("old-typed"));
    expect(qc.getQueryData(key)).toBeUndefined();
    expect(onSaved).not.toHaveBeenCalled();
    expect(screen.queryByText("Saved")).toBeNull();

    api.getMemoryEnv = () => env("allowed again");
    await user.click(screen.getByRole("button", { name: "Retry" }));
    expect((await value()).value).toBe("allowed again");
    expect(screen.queryByText("Saved")).toBeNull();
  });

  it("drops a pending save with its project, and keeps another project's save going", async () => {
    const { put, onSaved } = await saving();
    act(() => revokeReadScope(project(2)));
    expect(heldVariables("old-typed")).toBe(1);
    act(() => revokeReadScope(project(1)));
    expect(heldVariables("old-typed")).toBe(0);
    await put.answer(env("old-typed"));
    expect(qc.getQueryData(key)).toBeUndefined();
    expect(onSaved).not.toHaveBeenCalled();
  });

  it("finishes a save while another project is removed", async () => {
    const { put, onSaved } = await saving();
    act(() => revokeReadScope(project(2)));
    await put.answer(env("old-typed"));
    expect(onSaved).toHaveBeenCalledWith(1);
    expect((await value()).value).toBe("old-typed");
    expect(screen.getByText("Saved")).toBeInTheDocument();
  });

  it("keeps the draft through a busy server, saves on retry, and forgets the values of a failed save with the project", async () => {
    const { user, put, onSaved } = await saving();
    await put.answer({ status: 503, body: { error: "busy" } });
    expect((await value()).value).toBe("old-typed");
    act(() => revokeReadScope(project(2)));
    expect(heldVariables("old-typed")).toBe(1);
    api.putMemoryEnv = (_owner, body) => ({ status: 200, body });
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    act(() => revokeReadScope(project(1)));
    expect(heldVariables("old-typed")).toBe(0);
  });
});

describe("role editors", () => {
  const ROLE = 5 as WorkerRoleId;
  const roleKey = workerRoleDetailQueryKey(null, 1, ROLE);
  const envKey = memoryEnvQueryKey(null, { kind: "role", roleId: ROLE });

  async function opened() {
    const user = userEvent.setup();
    api.getWorkerRoles = () => ({ status: 200, body: { roles: [makeWorkerRoleView({ id: ROLE, projectId: 1, name: "reviewer" })] } });
    api.getWorkerRole = () => ({ status: 200, body: makeWorkerRoleDetail({ id: ROLE, projectId: 1, name: "reviewer", summary: "old summary" }) });
    api.getMemoryEnv = () => ({ status: 200, body: { entries: [{ key: "NAME", value: "old" }] } });
    render(<Page><WorkerRolesRow projectId={1} pmId={1} rev={0} readOnly={false} /></Page>);
    await user.click(await screen.findByRole("button", { name: /reviewer/ }));
    await screen.findByLabelText("Value for NAME");
    return user;
  }

  it("does not restore a refused role from a save that was still out", async () => {
    const user = await opened();
    const put = held();
    api.putWorkerRole = put.reply;
    await user.type(screen.getByDisplayValue("old summary"), " typed");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await put.sent();
    api.getWorkerRole = () => DENIED;
    await reread(roleKey);
    await put.answer({ status: 200, body: { changed: true, role: makeWorkerRoleDetail({ id: ROLE, projectId: 1, summary: "old summary typed" }) } });
    expect(qc.getQueryData(roleKey)).toBeUndefined();
    expect(heldVariables("typed")).toBe(0);
  });

  it("ties a role's variables to the role's own project", async () => {
    const user = await opened();
    const put = held();
    api.putMemoryEnv = put.reply;
    await user.type(screen.getByLabelText("Value for NAME"), "-typed");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await put.sent();
    act(() => revokeReadScope(project(2)));
    expect(heldVariables("old-typed")).toBe(1);
    act(() => revokeReadScope(project(1)));
    expect(heldVariables("old-typed")).toBe(0);
    api.getMemoryEnv = () => DENIED;
    await put.answer({ status: 200, body: { entries: [{ key: "NAME", value: "old-typed" }] } });
    expect(JSON.stringify(qc.getQueryData(envKey) ?? null)).not.toContain("typed");
  });
});

describe("memory files", () => {
  const treeKey = memoryTreeQueryKey(null, PM);
  const fileKey = memoryFileQueryKey(null, PM, "notes.md");
  const file = (content: string) => ({ path: "notes.md", content, bytes: content.length, updatedAt: 1 });
  const tree: Reply = { status: 200, body: { items: [{ path: "notes.md", bytes: 3, isDir: false, updatedAt: 1 }], totalBytes: 3 } };

  async function saving() {
    const user = userEvent.setup();
    const put = held();
    api.getMemoryTree = () => tree;
    api.getMemoryFile = () => ({ status: 200, body: file("old") });
    api.putMemoryFile = put.reply;
    render(<Page><MemoryEditor owner={PM} savedText="" syncKey="1" readOnly={false} saving={false} onSave={() => {}} /></Page>);
    await user.click(await screen.findByRole("button", { name: "Edit notes.md" }));
    await user.type(await screen.findByLabelText("notes.md content"), " typed");
    await user.click(screen.getAllByRole("button", { name: "Save" }).at(-1)!);
    await put.sent();
    return { user, put };
  }
  const saved: Reply = { status: 200, body: { changed: true, file: file("old typed"), totalBytes: 9 } };

  it("does not restore a refused file or its draft", async () => {
    const { user, put } = await saving();
    api.getMemoryFile = () => DENIED;
    await reread(fileKey);
    expect(heldVariables("typed")).toBe(0);
    await put.answer(saved);
    expect(qc.getQueryData(fileKey)).toBeUndefined();
    api.getMemoryFile = () => ({ status: 200, body: file("allowed again") });
    await user.click(screen.getByRole("button", { name: "Retry" }));
    expect((await screen.findByLabelText<HTMLTextAreaElement>("notes.md content")).value).toBe("allowed again");
  });

  it("does not rebuild a refused file list from one saved file", async () => {
    const { put } = await saving();
    api.getMemoryTree = () => DENIED;
    await reread(treeKey);
    await put.answer(saved);
    expect(qc.getQueryData(treeKey)).toBeUndefined();
  });
});

describe("writes sent by hooks", () => {
  const wrapper = Page;
  const run = (action: () => unknown) => act(async () => void action());

  function persona() {
    return renderHook(() => {
      const { load, set } = usePersona(1, 0);
      const alive = useAliveRef();
      const view = load.phase === "ready" ? load.persona : makePersonaView({ text: "none" });
      return { load, agent: useAgentEditor(1, view, set, alive), text: usePersonaText({ pmId: 1, persona: view, onUpdate: set, onReverted: () => {}, aliveRef: alive }) };
    }, { wrapper }).result;
  }

  it.each(["text", "undo", "model"] as const)("does not restore a refused persona from a late %s change", async (kind) => {
    const key = personaQueryKey(null, 1);
    const put = held();
    api.getPersona = () => ({ status: 200, body: makePersonaView({ text: "old" }) });
    api.putPersona = put.reply;
    api.revertPersona = put.reply;
    const page = persona();
    await waitFor(() => expect(page.current.load.phase).toBe("ready"));
    if (kind === "text") await run(() => page.current.text.save("old typed"));
    else if (kind === "undo") await run(() => page.current.text.revert(3));
    else {
      await run(() => page.current.agent.change({ ...page.current.agent.draft, vendor: "codex" }, "vendor"));
      await run(() => page.current.agent.save());
    }
    await put.sent();
    api.getPersona = () => DENIED;
    await reread(key);
    await put.answer({ status: 200, body: { changed: true, persona: makePersonaView({ text: "old typed" }) } });
    expect(qc.getQueryData(key)).toBeUndefined();
    expect(heldVariables("typed")).toBe(0);
  });

  it("does not restore a removed project's persona from an undo, whose address does not name the project", async () => {
    const key = personaQueryKey(null, 1);
    const put = held();
    api.revertPersona = put.reply;
    const page = persona();
    await waitFor(() => expect(page.current.load.phase).toBe("ready"));
    await run(() => page.current.text.revert(3));
    await put.sent();
    act(() => revokeReadScope(project(1)));
    await put.answer({ status: 200, body: { changed: true, persona: makePersonaView({ text: "removed" }) } });
    expect(qc.getQueryData(key)).toBeUndefined();
  });

  it.each([
    ["is still out", undefined],
    ["has failed", { status: 503, body: { error: "busy" } }],
    ["was saved", { status: 200, body: { entries: [] } }],
  ] as const)("takes the variables from the open form too when its write %s", async (_state, reply) => {
    const key = memoryEnvQueryKey(null, PM);
    const put = held();
    api.putMemoryEnv = put.reply;
    const form = renderHook(() => useReadMutation({ reads: () => key, send: (value: string) => localClient.putMemoryEnv(PM, { entries: [{ key: "NAME", value }] }) }, qc), { wrapper }).result;
    await run(() => form.current.mutate("typed"));
    await put.sent();
    if (reply !== undefined) await put.answer(reply);
    expect(form.current.variables).toBe("typed");
    const revoke = (id: number) => act(async () => {
      revokeReadScope(project(id));
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    await revoke(2);
    expect(form.current.variables).toBe("typed");
    await revoke(1);
    expect(form.current).toMatchObject({ status: "idle", variables: undefined, data: undefined, error: null });
  });

  it.each(["toggle", "rescan"] as const)("does not restore refused capabilities from a late %s", async (kind) => {
    const scope = { kind: "pm", pmId: 1 } as const;
    const key = capabilitiesQueryKey(LOCAL_DEVICE, scope);
    const answer = held();
    const page = renderHook(() => ({ view: useCapabilitiesView(scope), editor: useCapabilityEditor(scope) }), { wrapper }).result;
    await waitFor(() => expect(page.current.view.data).toBeDefined());
    const view = page.current.view.data;
    const allowed = api.getCapabilities;
    api.patchCapabilities = answer.reply;
    api.getCapabilities = (of, refresh) => (refresh ? answer.reply() : allowed(of, refresh));
    await run(() => (kind === "toggle" ? page.current.editor.apply([{ set: { "mcp:playwright": false } }]) : page.current.editor.refresh()));
    await answer.sent();
    api.getCapabilities = () => DENIED;
    await reread(key);
    await answer.answer({ status: 200, body: view });
    expect(qc.getQueryData(key)).toBeUndefined();
  });

  it.each(["refresh", "update"] as const)("does not restore refused providers from a late %s", async (kind) => {
    const key = PROVIDERS_QUERY_KEY(LOCAL_DEVICE);
    const answer = held();
    const page = renderHook(() => useProvidersSetting({ enabled: true }), { wrapper }).result;
    await waitFor(() => expect(qc.getQueryData(key)).toBeDefined());
    const status = qc.getQueryData<{ providers: unknown[] }>(key)!;
    api.providersStatus = answer.reply;
    api.providerUpdate = answer.reply;
    await run(() => (kind === "refresh" ? page.current.refresh() : page.current.update("codex")));
    await answer.sent();
    api.providersStatus = () => DENIED;
    await reread(key);
    api.providersStatus = () => ({ status: 200, body: status });
    await reread(key);
    const allowed = qc.getQueryData(key);
    await answer.answer({ status: 200, body: kind === "refresh" ? { ...status, stale: true } : { ...(status.providers[0] as object), vendor: "codex", stale: true } });
    expect(qc.getQueryData(key)).toBe(allowed);
  });

  it("empties the page when a manual refresh is refused", async () => {
    const key = PROVIDERS_QUERY_KEY(LOCAL_DEVICE);
    const page = renderHook(() => useProvidersSetting({ enabled: true }), { wrapper }).result;
    await waitFor(() => expect(qc.getQueryData(key)).toBeDefined());
    api.providersStatus = () => ({ status: 503, body: { error: "busy" } });
    await run(() => page.current.refresh());
    expect(qc.getQueryData(key)).toBeDefined();
    api.providersStatus = () => DENIED;
    await run(() => page.current.refresh());
    expect(qc.getQueryData(key)).toBeUndefined();
    expect(qc.getQueryState(key)).toMatchObject({ status: "error" });
  });
});
