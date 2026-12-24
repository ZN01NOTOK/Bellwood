import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { DeviceView } from "./devices.ts";
import { holdsLeaving } from "./leave-checks.ts";
import { matchesProviderSheet, useComputerRename, useComputersDrafts, useProviderSheet, useRelayDraft } from "./settings-drafts.ts";
import type { DeviceSettings } from "./settings-model.ts";

it("keeps one provider sheet in memory, with stable identity until the target or mode changes", () => {
  const storage = vi.spyOn(Storage.prototype, "setItem");
  try {
    const { result, rerender } = renderHook(useProviderSheet);
    act(() => {
      result.current.open({ deviceKey: "", vendor: "claude", mode: "account" });
    });
    const sheet = result.current.sheet;
    expect(sheet).toEqual({ id: 1, deviceKey: "", vendor: "claude", mode: "account" });
    expect(result.current.getCurrent()).toBe(sheet);
    rerender();
    expect(result.current.sheet).toBe(sheet);

    act(() => {
      result.current.setMode("signin", true);
    });
    expect(result.current.sheet).toEqual({ id: 2, deviceKey: "", vendor: "claude", mode: "signin", returnToAccount: true });
    expect(result.current.getCurrent()).toBe(result.current.sheet);

    act(() => {
      result.current.setMode("account");
    });
    expect(result.current.sheet).toEqual({ id: 3, deviceKey: "", vendor: "claude", mode: "account" });

    act(() => {
      result.current.close();
    });
    expect(result.current.sheet).toBeNull();
    expect(result.current.getCurrent()).toBeNull();
    expect(storage).not.toHaveBeenCalled();
  } finally {
    storage.mockRestore();
  }
});

it("assigns monotonic sheet ids across reopens and rejects stale id targets", () => {
  const { result } = renderHook(useProviderSheet);
  act(() => {
    result.current.open({ deviceKey: "tokyo", vendor: "codex", mode: "signin", returnToAccount: true });
  });
  const first = result.current.sheet!;
  expect(first.id).toBe(1);

  act(() => {
    result.current.close({ id: first.id, deviceKey: "tokyo", vendor: "claude" });
    result.current.close({ id: first.id, deviceKey: "", vendor: "codex" });
    result.current.close({ id: first.id, deviceKey: "tokyo", vendor: "codex", mode: "account" });
    result.current.close({ id: first.id + 1, deviceKey: "tokyo", vendor: "codex", mode: "signin" });
  });
  expect(result.current.sheet).toBe(first);

  act(() => {
    result.current.setMode("account", false, { id: first.id, deviceKey: "tokyo", vendor: "claude", mode: "signin" });
    result.current.setMode("account", false, { id: first.id, deviceKey: "", vendor: "codex", mode: "signin" });
    result.current.setMode("account", false, { id: first.id + 1, deviceKey: "tokyo", vendor: "codex", mode: "signin" });
  });
  expect(result.current.sheet).toBe(first);

  act(() => {
    result.current.setMode("account", false, { id: first.id, deviceKey: "tokyo", vendor: "codex", mode: "signin" });
  });
  const account = result.current.sheet!;
  expect(account).toEqual({ id: 2, deviceKey: "tokyo", vendor: "codex", mode: "account" });

  act(() => {
    result.current.close({ id: account.id, deviceKey: "tokyo", vendor: "codex", mode: "account" });
  });
  expect(result.current.sheet).toBeNull();

  act(() => {
    result.current.open({ deviceKey: "tokyo", vendor: "codex", mode: "signin", returnToAccount: true });
  });
  const reopened = result.current.sheet!;
  expect(reopened.id).toBe(3);
  expect(matchesProviderSheet(reopened, { id: first.id, deviceKey: "tokyo", vendor: "codex", mode: "signin" })).toBe(false);
  expect(matchesProviderSheet(reopened, { id: reopened.id, deviceKey: "tokyo", vendor: "codex", mode: "signin" })).toBe(true);

  act(() => {
    result.current.setMode("account", false, { id: first.id, deviceKey: "tokyo", vendor: "codex", mode: "signin" });
    result.current.close({ id: first.id, deviceKey: "tokyo", vendor: "codex", mode: "signin" });
  });
  expect(result.current.sheet).toBe(reopened);

  act(() => {
    const transitioned = result.current.setMode("account", false, {
      id: reopened.id,
      deviceKey: "tokyo",
      vendor: "codex",
      mode: "signin",
    });
    expect(result.current.getCurrent()).toBe(transitioned);
    expect(transitioned?.id).toBe(4);
  });
});

it("replaces an earlier rename when another device starts editing, and clears it on finish", () => {
  const { result } = renderHook(useComputerRename);
  act(() => result.current.start("", "Mac"));
  act(() => result.current.setName("Office Mac"));
  expect(result.current.rename).toEqual({ deviceKey: "", name: "Office Mac" });
  act(() => result.current.start("remote", "Tokyo"));
  expect(result.current.rename).toEqual({ deviceKey: "remote", name: "Tokyo" });
  act(() => result.current.finish());
  act(() => result.current.setName("Ignored"));
  expect(result.current.rename).toBeNull();
});

describe("what is typed about the computers", () => {
  const mac = { key: "", info: { name: "Office Mac" } } as DeviceView;
  const tokyo = { key: "tokyo", info: { name: "Tokyo" } } as DeviceView;
  const settings = (...devices: DeviceView[]): DeviceSettings => ({ devices, onChanged: () => {} });
  const both = settings(mac, tokyo);
  const boot = () => renderHook(({ shown }: { shown: DeviceSettings | null }) => useComputersDrafts(shown), { initialProps: { shown: both } as { shown: DeviceSettings | null } });
  const unsaved = () => holdsLeaving("unsaved");

  it("is unsaved while a name differs, and until it is cancelled", () => {
    const { result } = boot();
    act(() => result.current.rename.start("tokyo", "Tokyo"));
    expect(unsaved()).toBe(false);
    act(() => result.current.rename.setName("Osaka"));
    expect(unsaved()).toBe(true);
    act(() => result.current.rename.finish());
    expect(unsaved()).toBe(false);
  });

  it("is unsaved while there is an address, whether its field shows or not", () => {
    const { result } = boot();
    act(() => { result.current.relayDraft.setOpen(true); result.current.relayDraft.setUrl("  "); });
    expect(unsaved()).toBe(false);
    act(() => { result.current.relayDraft.setUrl("https://relay.example.com"); result.current.relayDraft.setOpen(false); });
    expect(unsaved()).toBe(true);
    act(() => result.current.relayDraft.reset());
    expect(unsaved()).toBe(false);
  });

  it.each([["the computer is gone", settings(mac)], ["Settings is closed", null]])("holds nothing up once %s", (_, shown) => {
    const { result, rerender } = boot();
    act(() => { result.current.rename.start("tokyo", "Tokyo"); result.current.rename.setName("Osaka"); });
    expect(unsaved()).toBe(true);
    rerender({ shown });
    expect([unsaved(), result.current.rename.rename]).toEqual([false, null]);
    rerender({ shown: both });
    expect(unsaved()).toBe(false);
  });
});

it("keeps custom relay open state and URL draft in memory until reset", () => {
  const { result } = renderHook(useRelayDraft);
  expect(result.current.open).toBe(false);
  expect(result.current.url).toBe("");
  act(() => result.current.setOpen(true));
  act(() => result.current.setUrl("https://relay.studio.test"));
  expect(result.current.open).toBe(true);
  expect(result.current.url).toBe("https://relay.studio.test");
  act(() => result.current.reset());
  expect(result.current.open).toBe(false);
  expect(result.current.url).toBe("");
});
