import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { serverInfoFor, type MemoryEnvEntry, type MemoryOwner } from "../../shared/index.ts";
import { localClient } from "../client.ts";
import { DeviceScope } from "../device-scope.tsx";
import { FakeApi, makeSnapshot } from "../test-utils.ts";
import { UnsavedGuardProvider } from "../unsaved-guard.tsx";
import { memoryEnvQueryKey } from "../worker-roles-model.ts";
import { MemoryEnvEditor } from "./MemoryEnvEditor.tsx";

let api: FakeApi;
let qc: QueryClient;

beforeEach(() => {
  api = new FakeApi(makeSnapshot({}));
  api.install();
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

afterEach(() => {
  qc.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function renderEnv(props: { owner?: MemoryOwner; readOnly?: boolean; rev?: number; onSaved?: (count: number) => void } = {}) {
  const owner = props.owner ?? { kind: "pm", pmId: 1 };
  return render(
    <QueryClientProvider client={qc}>
      <DeviceScope client={localClient} server={serverInfoFor("darwin")}>
        <UnsavedGuardProvider>
          <MemoryEnvEditor
            owner={owner}
            readOnly={props.readOnly ?? false}
            {...(props.rev !== undefined ? { rev: props.rev } : {})}
            {...(props.onSaved !== undefined ? { onSaved: props.onSaved } : {})}
          />
        </UnsavedGuardProvider>
      </DeviceScope>
    </QueryClientProvider>,
  );
}

describe("MemoryEnvEditor", () => {
  it("masks saved values by default, toggles reveal per row, validates reserved/duplicate keys, and re-masks after save", async () => {
    const user = userEvent.setup();
    let stored: MemoryEnvEntry[] = [{ key: "GH_TOKEN", value: "ghp_secret_12345" }];
    api.getMemoryEnv = () => ({ status: 200, body: { entries: stored } });
    api.putMemoryEnv = (_owner, body) => {
      stored = [...body.entries];
      return { status: 200, body: { entries: stored } };
    };
    const onSaved = vi.fn();
    renderEnv({ onSaved });

    const valueInput = (await screen.findByLabelText("Value for GH_TOKEN")) as HTMLInputElement;
    expect(valueInput.type).toBe("password");
    expect(valueInput.value).toBe("ghp_secret_12345");

    const toggle = screen.getByRole("button", { name: "Show value for GH_TOKEN" });
    expect(toggle).toHaveAttribute("aria-pressed", "false");
    await user.click(toggle);
    expect(valueInput.type).toBe("text");
    expect(screen.getByRole("button", { name: "Hide value for GH_TOKEN" })).toHaveAttribute("aria-pressed", "true");

    await user.click(screen.getByRole("button", { name: "Add variable" }));
    const nameInputs = screen.getAllByLabelText("Variable name") as HTMLInputElement[];
    expect(nameInputs).toHaveLength(2);
    await user.type(nameInputs[1]!, "HUB_TOKEN");
    expect(screen.getByText(/reserved by the runtime/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();

    await user.clear(nameInputs[1]!);
    await user.type(nameInputs[1]!, "gh_token");
    expect(screen.getByText(/Duplicate environment variable name/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();

    await user.clear(nameInputs[1]!);
    await user.type(nameInputs[1]!, "DEPLOY_TARGET");
    await user.type(screen.getByLabelText("Value for DEPLOY_TARGET"), "staging");

    const saveBtn = screen.getByRole("button", { name: "Save" });
    expect(saveBtn).toBeEnabled();
    await user.click(saveBtn);

    expect(await screen.findByRole("status")).toHaveTextContent("Saved");
    expect(onSaved).toHaveBeenCalledWith(2);
    expect(stored).toEqual([
      { key: "GH_TOKEN", value: "ghp_secret_12345" },
      { key: "DEPLOY_TARGET", value: "staging" },
    ]);
    // Saving resets all revealed inputs back to masked password fields.
    await waitFor(() => {
      expect((screen.getByLabelText("Value for GH_TOKEN") as HTMLInputElement).type).toBe("password");
    });
  });

  it("supports discarding edits and renders read-only without mutation controls", async () => {
    const user = userEvent.setup();
    api.getMemoryEnv = () => ({ status: 200, body: { entries: [{ key: "API_KEY", value: "abc123456" }] } });
    const { rerender } = renderEnv();

    await screen.findByLabelText("Value for API_KEY");
    await user.click(screen.getByRole("button", { name: "Remove API_KEY" }));
    expect(screen.getByText("No variables")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Discard" }));
    expect(screen.getByLabelText("Value for API_KEY")).toBeInTheDocument();
    expect(api.callsTo("PUT", /\/env$/)).toHaveLength(0);

    rerender(
      <QueryClientProvider client={qc}>
        <DeviceScope client={localClient} server={serverInfoFor("darwin")}>
          <UnsavedGuardProvider>
            <MemoryEnvEditor owner={{ kind: "pm", pmId: 1 }} readOnly />
          </UnsavedGuardProvider>
        </DeviceScope>
      </QueryClientProvider>,
    );
    expect(screen.queryByRole("button", { name: "Add variable" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Remove API_KEY" })).not.toBeInTheDocument();
    expect(screen.getByLabelText("Value for API_KEY")).toBeDisabled();
  });

  it("keeps newly saved entries when an overlapping slow GET resolves with older values", async () => {
    const user = userEvent.setup();
    const owner: MemoryOwner = { kind: "pm", pmId: 1 };
    let getCount = 0;
    let resolveSlowGet!: (reply: { status: number; body: { entries: MemoryEnvEntry[] } }) => void;

    api.getMemoryEnv = () => {
      getCount += 1;
      if (getCount === 1) {
        return { status: 200, body: { entries: [{ key: "API_SECRET", value: "OLD_SECRET" }] } };
      }
      return new Promise((resolve) => {
        resolveSlowGet = resolve;
      });
    };
    api.putMemoryEnv = (_owner, body) => ({ status: 200, body: { entries: [...body.entries] } });

    const { rerender } = renderEnv({ owner, rev: 0 });
    const valueInput = (await screen.findByLabelText("Value for API_SECRET")) as HTMLInputElement;
    expect(valueInput.value).toBe("OLD_SECRET");

    rerender(
      <QueryClientProvider client={qc}>
        <DeviceScope client={localClient} server={serverInfoFor("darwin")}>
          <UnsavedGuardProvider>
            <MemoryEnvEditor owner={owner} readOnly={false} rev={1} />
          </UnsavedGuardProvider>
        </DeviceScope>
      </QueryClientProvider>,
    );
    await waitFor(() => expect(getCount).toBe(2));

    await user.clear(valueInput);
    await user.type(valueInput, "NEW_SECRET");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByRole("status")).toHaveTextContent("Saved");

    resolveSlowGet({ status: 200, body: { entries: [{ key: "API_SECRET", value: "OLD_SECRET" }] } });
    await waitFor(() => expect(qc.isFetching({ queryKey: memoryEnvQueryKey(null, owner) })).toBe(0));

    expect((screen.getByLabelText("Value for API_SECRET") as HTMLInputElement).value).toBe("NEW_SECRET");
    expect(qc.getQueryData(memoryEnvQueryKey(null, owner))).toEqual({
      entries: [{ key: "API_SECRET", value: "NEW_SECRET" }],
    });
  });

  it("ignores stale save success and error callbacks after switching owners or unmounting", async () => {
    const user = userEvent.setup();
    const owner1: MemoryOwner = { kind: "pm", pmId: 1 };
    const owner2: MemoryOwner = { kind: "pm", pmId: 2 };
    let resolvePut1!: (reply: { status: number; body: { entries: MemoryEnvEntry[] } }) => void;
    let resolvePut2!: (reply: { status: number; body: { error: string; message: string } }) => void;
    let putCount = 0;

    api.getMemoryEnv = (owner) => ({
      status: 200,
      body: {
        entries:
          owner.kind === "pm" && owner.pmId === 1
            ? [{ key: "PM1_KEY", value: "pm1_old" }]
            : [{ key: "PM2_KEY", value: "pm2_val" }],
      },
    });
    api.putMemoryEnv = () => {
      putCount += 1;
      if (putCount === 1) {
        return new Promise((resolve) => {
          resolvePut1 = resolve;
        });
      }
      return new Promise((resolve) => {
        resolvePut2 = resolve;
      });
    };

    const onSaved = vi.fn();
    const { rerender, unmount } = renderEnv({ owner: owner1, onSaved });
    const pm1Input = (await screen.findByLabelText("Value for PM1_KEY")) as HTMLInputElement;
    await user.clear(pm1Input);
    await user.type(pm1Input, "pm1_new");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(putCount).toBe(1));

    rerender(
      <QueryClientProvider client={qc}>
        <DeviceScope client={localClient} server={serverInfoFor("darwin")}>
          <UnsavedGuardProvider>
            <MemoryEnvEditor owner={owner2} readOnly={false} onSaved={onSaved} />
          </UnsavedGuardProvider>
        </DeviceScope>
      </QueryClientProvider>,
    );
    const pm2Input = (await screen.findByLabelText("Value for PM2_KEY")) as HTMLInputElement;
    await user.type(pm2Input, "_draft");

    resolvePut1({ status: 200, body: { entries: [{ key: "PM1_KEY", value: "pm1_new" }] } });
    await waitFor(() => expect(qc.isMutating()).toBe(0));

    expect(onSaved).not.toHaveBeenCalled();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect((screen.getByLabelText("Value for PM2_KEY") as HTMLInputElement).value).toBe("pm2_val_draft");
    expect(qc.getQueryData(memoryEnvQueryKey(null, owner2))).toEqual({
      entries: [{ key: "PM2_KEY", value: "pm2_val" }],
    });

    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(putCount).toBe(2));

    rerender(
      <QueryClientProvider client={qc}>
        <DeviceScope client={localClient} server={serverInfoFor("darwin")}>
          <UnsavedGuardProvider>
            <MemoryEnvEditor owner={owner1} readOnly={false} onSaved={onSaved} />
          </UnsavedGuardProvider>
        </DeviceScope>
      </QueryClientProvider>,
    );
    await screen.findByLabelText("Value for PM1_KEY");

    resolvePut2({ status: 400, body: { error: "invalid", message: "stale pm2 failure" } });
    await waitFor(() => expect(qc.isMutating()).toBe(0));
    expect(screen.queryByText("stale pm2 failure")).not.toBeInTheDocument();

    unmount();
  });
});
