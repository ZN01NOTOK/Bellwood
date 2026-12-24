import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { beforeEach, expect, it } from "vitest";
import type { VendorSyncChoice, VendorSyncHostBound, VendorSyncPreviewResponse } from "../shared/index.ts";
import { FakeApi, makeSnapshot } from "./test-utils.ts";
import { useVendorSyncSetting } from "./vendor-sync-model.ts";

const boundTo = (app: string | undefined, ...vendors: VendorSyncHostBound["sources"][number]["vendor"][]): VendorSyncHostBound =>
  ({ ...(app !== undefined && { app }), sources: vendors.map((vendor) => ({ vendor, label: vendor })), reason: "Runs from inside an app" });

let api: FakeApi;
let kept: VendorSyncChoice[] | undefined;
let hostBound: VendorSyncHostBound | undefined;

beforeEach(() => {
  kept = [];
  hostBound = undefined;
  api = new FakeApi(makeSnapshot({}));
  api.vendorSyncPreview = () => {
    const body: VendorSyncPreviewResponse = {
      scannedAt: 1, truncated: false, skills: [], nonSyncable: [], hostBoundConfirmSupported: true, ...(kept && { choices: kept }),
      mcpServers: [{
        key: "helper", name: "helper", transport: "stdio", maskedTarget: "helper", maskedAuth: [], usesMcpRemoteBridge: false, ...(hostBound && { hostBound }),
        vendors: [{ vendor: "codex", label: "Codex", status: "present" }, { vendor: "claude", label: "Claude Code", status: "will_add" }],
      }],
    };
    return { status: 200, body };
  };
  api.vendorSyncChoice = (body) => {
    kept = [body];
    return { status: 200, body };
  };
  api.install();
});

/** Opens config sync anew, as after a reload. */
async function open() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const { result } = renderHook(() => useVendorSyncSetting(), { wrapper: ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client: qc }, children) });
  act(() => result.current.previewVendorSync());
  await waitFor(() => expect(result.current.preview).not.toBeNull());
  return {
    isOn: () => result.current.checkedMcp.has("helper"),
    turn: async (on: boolean) => {
      act(() => result.current.toggleMcp("helper", on));
      await waitFor(() => expect(result.current.checkedMcp.has("helper")).toBe(on));
    },
    sync: async () => {
      const before = api.callsTo("POST", /vendor-sync/).length;
      act(() => result.current.applyVendorSync());
      await waitFor(() => expect(api.callsTo("POST", /vendor-sync/)).toHaveLength(before + 1));
      return api.callsTo("POST", /vendor-sync/).at(-1)!.body as { selectedMcpKeys: string[]; confirmedHostBoundMcpKeys: string[] };
    },
  };
}

it("asks again for a connector that became part of an app after it was turned on", async () => {
  const before = await open();
  await before.turn(false);
  await before.turn(true);
  hostBound = boundTo("ChatGPT", "codex");
  const after = await open();
  expect(after.isOn()).toBe(false);
  expect(await after.sync()).toMatchObject({ selectedMcpKeys: [], confirmedHostBoundMcpKeys: [] });
});

it.each([
  ["another app", boundTo("Notes", "codex")],
  ["an app without a name", boundTo(undefined, "codex")],
  ["another provider", boundTo("ChatGPT", "cursor")],
])("asks again when the connector now comes from %s", async (_name, next) => {
  hostBound = boundTo("ChatGPT", "codex");
  await (await open()).turn(true);
  hostBound = next;
  const after = await open();
  expect(after.isOn()).toBe(false);
  expect((await after.sync()).confirmedHostBoundMcpKeys).toEqual([]);
});

it("keeps an app’s connector on once the user turned it on, also after Sync copied it to more providers", async () => {
  hostBound = boundTo("ChatGPT", "codex");
  const first = await open();
  expect(first.isOn()).toBe(false);
  await first.turn(true);
  expect((await first.sync()).confirmedHostBoundMcpKeys).toEqual(["helper"]);
  expect((await open()).isOn()).toBe(true);
  hostBound = boundTo("ChatGPT", "claude", "codex");
  const later = await open();
  expect(later.isOn()).toBe(true);
  expect((await later.sync()).confirmedHostBoundMcpKeys).toEqual(["helper"]);
});

it("keeps a connector off whatever it turned into", async () => {
  await (await open()).turn(false);
  for (const next of [boundTo("ChatGPT", "codex"), boundTo("Notes", "cursor"), undefined]) {
    hostBound = next;
    expect((await open()).isOn()).toBe(false);
  }
});

it("takes a choice that does not say what it was for, or no choices at all, as not confirmed", async () => {
  hostBound = boundTo("ChatGPT", "codex");
  for (const older of [[{ kind: "mcp" as const, key: "helper", choice: "sync" as const }], undefined]) {
    kept = older;
    expect((await open()).isOn()).toBe(false);
  }
});
