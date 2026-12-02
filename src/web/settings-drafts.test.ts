import { act, renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { useComputerRename, useProviderSheet } from "./settings-drafts.ts";

it("keeps one provider sheet in memory, with stable identity until the target or mode changes", () => {
  const storage = vi.spyOn(Storage.prototype, "setItem");
  try {
    const { result, rerender } = renderHook(useProviderSheet);
    act(() => result.current.open({ deviceKey: "", vendor: "claude", mode: "account" }));
    const sheet = result.current.sheet;
    rerender();
    expect(result.current.sheet).toBe(sheet);
    act(() => result.current.setMode("signin", true));
    expect(result.current.sheet).toEqual({ deviceKey: "", vendor: "claude", mode: "signin", returnToAccount: true });
    act(() => result.current.setMode("account"));
    expect(result.current.sheet).toEqual({ deviceKey: "", vendor: "claude", mode: "account" });
    act(() => result.current.close());
    expect(result.current.sheet).toBeNull();
    expect(storage).not.toHaveBeenCalled();
  } finally {
    storage.mockRestore();
  }
});

it("ignores target-scoped close and setMode calls when the sheet moved to another vendor, device, or mode", () => {
  const { result } = renderHook(useProviderSheet);
  act(() => result.current.open({ deviceKey: "tokyo", vendor: "codex", mode: "signin", returnToAccount: true }));
  const opened = result.current.sheet;

  act(() => result.current.close({ deviceKey: "tokyo", vendor: "claude" }));
  act(() => result.current.close({ deviceKey: "", vendor: "codex" }));
  act(() => result.current.close({ deviceKey: "tokyo", vendor: "codex", mode: "account" }));
  expect(result.current.sheet).toBe(opened);

  act(() => result.current.setMode("account", false, { deviceKey: "tokyo", vendor: "claude", mode: "signin" }));
  act(() => result.current.setMode("account", false, { deviceKey: "", vendor: "codex", mode: "signin" }));
  expect(result.current.sheet).toBe(opened);

  act(() => result.current.setMode("account", false, { deviceKey: "tokyo", vendor: "codex", mode: "signin" }));
  expect(result.current.sheet).toEqual({ deviceKey: "tokyo", vendor: "codex", mode: "account" });

  act(() => result.current.close({ deviceKey: "tokyo", vendor: "codex", mode: "account" }));
  expect(result.current.sheet).toBeNull();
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
