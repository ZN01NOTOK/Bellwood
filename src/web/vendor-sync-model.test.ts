import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { beforeEach, expect, it } from "vitest";
import { bindingHolds, type VendorSyncApplyRequest, type VendorSyncChoice, type VendorSyncHostBound, type VendorSyncPreviewResponse } from "../shared/index.ts";
import { FakeApi, makeSnapshot } from "./test-utils.ts";
import { useVendorSyncSetting } from "./vendor-sync-model.ts";

const boundTo = (app: string | undefined, ...vendors: VendorSyncHostBound["sources"][number]["vendor"][]): VendorSyncHostBound =>
  ({ ...(app !== undefined && { app }), sources: vendors.map((vendor) => ({ vendor, label: vendor })), reason: "Runs from inside an app" });

let api: FakeApi;
let kept: VendorSyncChoice[] | undefined;
let hostBound: VendorSyncHostBound | undefined;
let computer: Pick<VendorSyncPreviewResponse, "hostBoundConfirmSupported" | "hostBoundIdentitySupported">;

beforeEach(() => {
  kept = [];
  hostBound = undefined;
  computer = { hostBoundConfirmSupported: true, hostBoundIdentitySupported: true };
  api = new FakeApi(makeSnapshot({}));
  api.vendorSyncPreview = () => {
    const body: VendorSyncPreviewResponse = {
      scannedAt: 1, truncated: false, skills: [], nonSyncable: [], ...computer, ...(kept && { choices: kept }),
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
  // Checks like the computer does, against what is there now.
  api.vendorSyncApply = ({ selectedMcpKeys, confirmedHostBound }) => {
    const unconfirmedMcpKeys = selectedMcpKeys.filter((key) => !bindingHolds(confirmedHostBound?.find((own) => own.key === key)?.boundTo, hostBound));
    return {
      status: 200,
      body: { backupId: null, syncedMcpCount: selectedMcpKeys.length - unconfirmedMcpKeys.length, unconfirmedMcpKeys, removedMcpCount: 0, linkedSkillCount: 0, unlinkedSkillCount: 0, preservedPrivateSkillCount: 0, updatedFiles: 0 },
    };
  };
  api.install();
});
const confirmed = (app: string, ...vendors: VendorSyncHostBound["sources"][number]["vendor"][]) => [{ key: "helper", boundTo: { app, vendors } }];

/** Opens config sync anew, as after a reload, or with `cache` as on a later visit. */
async function open({ cache = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } }), keep = false } = {}) {
  const { result, unmount } = renderHook(() => useVendorSyncSetting(undefined, "capabilities", { keep }), { wrapper: ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client: cache }, children) });
  if (result.current.preview === null) act(() => result.current.previewVendorSync());
  await waitFor(() => expect(result.current.preview).not.toBeNull());
  return {
    result, unmount, cache,
    isOn: () => result.current.checkedMcp.has("helper"),
    turn: async (on: boolean) => {
      act(() => result.current.toggleMcp("helper", on));
      await waitFor(() => expect(result.current.checkedMcp.has("helper")).toBe(on));
    },
    sync: async () => {
      const before = api.callsTo("POST", /vendor-sync/).length;
      act(() => result.current.applyVendorSync());
      await waitFor(() => expect(api.callsTo("POST", /vendor-sync/)).toHaveLength(before + 1));
      await waitFor(() => expect(result.current.applying).toBe(false));
      return api.callsTo("POST", /vendor-sync/).at(-1)!.body as VendorSyncApplyRequest;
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
  expect(await after.sync()).toMatchObject({ selectedMcpKeys: [], confirmedHostBound: [] });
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
  expect((await after.sync()).confirmedHostBound).toEqual([]);
});

it.each([false, true])("does not sync another app’s connector that took the name after the page showed it, and says so (kept preview: %s)", async (keep) => {
  hostBound = boundTo("ChatGPT", "codex");
  let page = await open({ keep });
  await page.turn(true);
  act(() => page.result.current.previewVendorSync());
  await waitFor(() => expect(page.result.current.scanning).toBe(false));
  if (keep) {
    page.unmount();
    page = await open({ keep, cache: page.cache });
    expect(page.result.current.isEarlier).toBe(true);
  }
  expect(page.isOn()).toBe(true);
  hostBound = boundTo("Notes", "codex");
  expect((await page.sync()).confirmedHostBound).toEqual(confirmed("ChatGPT", "codex"));
  await waitFor(() => expect(page.result.current.notice).toBe("helper changed and wasn’t synced. Check it, then turn it on again."));
  expect(page.isOn()).toBe(false);
  expect(page.result.current.preview!.mcpServers[0]!.hostBound!.app).toBe("Notes");
  expect(page.result.current.lastSummary).toBeNull();
  await page.turn(true);
  expect(page.result.current.notice).toBeNull();
  expect((await page.sync()).confirmedHostBound).toEqual(confirmed("Notes", "codex"));
  await waitFor(() => expect(page.result.current.lastSummary).toBe("1 MCP synced"));
});

it("says the same for a connector that only now became part of an app, and when it cannot be scanned again", async () => {
  const page = await open();
  hostBound = boundTo("ChatGPT", "codex");
  const { preview } = page.result.current;
  api.vendorSyncPreview = () => ({ status: 500, body: { error: "scan failed" } });
  expect((await page.sync()).confirmedHostBound).toEqual([]);
  await waitFor(() => expect(page.result.current.notice).toMatch(/^helper changed/));
  expect(page.result.current.preview).toBe(preview);
});

it.each([true, undefined])("sends no app’s connector to a computer that cannot check which one was confirmed, and says why (takes keys: %s)", async (takesKeys) => {
  computer = takesKeys ? { hostBoundConfirmSupported: true } : {};
  kept = undefined;
  hostBound = boundTo("ChatGPT", "codex");
  const page = await open();
  await page.turn(true);
  const sent = await page.sync();
  expect(sent.selectedMcpKeys).toEqual([]);
  expect(sent).not.toHaveProperty("confirmedHostBound");
  expect(sent.confirmedHostBoundMcpKeys).toEqual(takesKeys && []);
  await waitFor(() => expect(page.result.current.notice).toBe("helper wasn’t synced. Update Bellwood on that computer to sync connectors that belong to an app."));
});

it("keeps an app’s connector on once the user turned it on, also after Sync copied it to more providers", async () => {
  hostBound = boundTo("ChatGPT", "codex");
  const first = await open();
  expect(first.isOn()).toBe(false);
  await first.turn(true);
  expect((await first.sync()).confirmedHostBound).toEqual(confirmed("ChatGPT", "codex"));
  expect((await open()).isOn()).toBe(true);
  hostBound = boundTo("ChatGPT", "claude", "codex");
  const later = await open();
  expect(later.isOn()).toBe(true);
  expect((await later.sync()).confirmedHostBound).toEqual(confirmed("ChatGPT", "claude", "codex"));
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
