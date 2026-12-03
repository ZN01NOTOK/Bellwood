import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { serverInfoFor, type MemoryEnvEntry, type MemoryOwner } from "../../shared/index.ts";
import { localClient } from "../client.ts";
import { DeviceScope } from "../device-scope.tsx";
import { FakeApi, makeSnapshot } from "../test-utils.ts";
import { UnsavedGuardProvider } from "../unsaved-guard.tsx";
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

function renderEnv(props: { owner?: MemoryOwner; readOnly?: boolean; onSaved?: (count: number) => void } = {}) {
  const owner = props.owner ?? { kind: "pm", pmId: 1 };
  return render(
    <QueryClientProvider client={qc}>
      <DeviceScope client={localClient} server={serverInfoFor("darwin")}>
        <UnsavedGuardProvider>
          <MemoryEnvEditor
            owner={owner}
            readOnly={props.readOnly ?? false}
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
});
