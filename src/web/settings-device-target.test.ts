import { createElement, type ReactNode } from "react";
import { act, renderHook } from "@testing-library/react";
import { expect, it } from "vitest";
import type { DeviceInfo } from "../shared/index.ts";
import { localClient } from "./client.ts";
import type { DeviceView } from "./devices.ts";
import { SettingsDeviceTargetContext, selectableSettingsComputers, settingsComputerLabel, useSettingsDeviceTarget } from "./settings-device-target.ts";
import { useStableComputerPms, useStableSettingsComputers } from "./shell-actions.ts";
import { initialState, type HubState } from "./state.ts";
import { makePm } from "./test-utils.ts";

const TOKYO = "3f2b8c1e-4d5a-4b6c-9e7f-0a1b2c3d4e5f";
const OLD = "33333333-3333-4333-8333-333333333333";

function view(id: string, name: string, status: DeviceView["status"], self = false): DeviceView {
  const info: DeviceInfo = { id, name, platform: "darwin", self, online: status === "online", link: self ? "local" : "relay", fingerprint: null };
  return { key: self ? "" : id, info, state: initialState, status, lastOnlineAt: 1_000 };
}

const mac = view("a0b1c2d3-e4f5-4a6b-8c7d-9e0f1a2b3c4d", "Mac", "online", true);

it("offers this computer first plus every computer that is not offline, and only when there are two of them", () => {
  const fleet = [view(TOKYO, "Tokyo", "online"), mac, view(OLD, "Old", "reconnecting"), view("44444444-4444-4444-8444-444444444444", "New", "connecting"), view("55555555-5555-4555-8555-555555555555", "Gone", "unreachable")];
  expect(selectableSettingsComputers(fleet).map((d) => d.info.name)).toEqual(["Mac", "Tokyo", "Old", "New"]);
  expect(selectableSettingsComputers(fleet)).toBe(selectableSettingsComputers(fleet));
  expect(selectableSettingsComputers([mac, view(OLD, "Old", "offline")])).toEqual([]);
  expect(selectableSettingsComputers(null)).toEqual([]);
  expect(settingsComputerLabel(mac)).toBe("This computer");
  expect(settingsComputerLabel(fleet[0]!)).toBe("Tokyo");
});

it("falls back to this computer while the picked one is unreachable and restarts from a new initial computer", () => {
  let devices: readonly DeviceView[] = [mac, view(TOKYO, "Tokyo", "online")];
  const { result, rerender } = renderHook(({ initial }) => useSettingsDeviceTarget(devices, initial), { initialProps: { initial: TOKYO } });
  expect(result.current.deviceKey).toBe(TOKYO);
  expect(result.current.client.device).toBe(TOKYO);

  devices = [mac, view(TOKYO, "Tokyo", "offline")];
  rerender({ initial: TOKYO });
  expect(result.current.deviceKey).toBe("");
  expect(result.current.client).toBe(localClient);

  devices = [mac, view(TOKYO, "Tokyo", "online")];
  rerender({ initial: TOKYO });
  act(() => result.current.selectDevice(""));
  expect(result.current.deviceKey).toBe("");
  rerender({ initial: "" });
  rerender({ initial: TOKYO });
  expect(result.current.deviceKey).toBe(TOKYO);
});

it("keeps Settings computers, projects and target stable across a pulse that changes only live state", () => {
  const ready = (pms: HubState["pms"]): HubState => ({ ...initialState, phase: "ready", pms });
  const macPms = [makePm({ id: 1, name: "Mac project" })];
  const tokyo = view(TOKYO, "Tokyo", "online");
  let devices: readonly DeviceView[] = [{ ...mac, state: ready(macPms) }, { ...tokyo, state: ready([]) }];
  const { result, rerender } = renderHook(() => {
    const computers = useStableSettingsComputers(devices);
    return { computers, pms: useStableComputerPms(devices), target: useSettingsDeviceTarget(computers, TOKYO) };
  });
  const first = result.current;
  expect(first.pms.get("")).toBe(macPms);

  devices = devices.map((d) => ({ ...d, state: { ...d.state, personaRev: { 1: 2 } } }));
  rerender();
  expect(result.current.computers).toBe(first.computers);
  expect(result.current.pms).toBe(first.pms);
  expect(result.current.target).toBe(first.target);

  devices = [devices[0]!, { ...devices[1]!, status: "offline" }];
  rerender();
  expect(result.current.computers).not.toBe(first.computers);
  expect(result.current.computers[0]).toBe(first.computers[0]);
  expect(result.current.pms).toBe(first.pms);
  expect(result.current.target.deviceKey).toBe("");

  const morePms = [...macPms, makePm({ id: 2, name: "Second" })];
  devices = [{ ...devices[0]!, state: ready(morePms) }, devices[1]!];
  rerender();
  expect(result.current.pms.get("")).toBe(morePms);
});

it("shares one selected computer across tabs inside SettingsDeviceTargetContext", () => {
  const devices: readonly DeviceView[] = [mac, view(TOKYO, "Tokyo", "online")];
  function SharedScope({ children }: { children: ReactNode }) {
    const shared = useSettingsDeviceTarget(devices, TOKYO);
    return createElement(SettingsDeviceTargetContext.Provider, { value: shared }, children);
  }
  const { result } = renderHook(
    () => ({
      providers: useSettingsDeviceTarget(devices, ""),
      capabilities: useSettingsDeviceTarget(devices, ""),
      resources: useSettingsDeviceTarget(devices, ""),
    }),
    { wrapper: SharedScope },
  );
  expect(result.current.providers.deviceKey).toBe(TOKYO);
  expect(result.current.capabilities.deviceKey).toBe(TOKYO);
  expect(result.current.resources.deviceKey).toBe(TOKYO);
  expect(result.current.providers).toBe(result.current.capabilities);

  act(() => result.current.capabilities.selectDevice(""));
  expect(result.current.providers.deviceKey).toBe("");
  expect(result.current.capabilities.deviceKey).toBe("");
  expect(result.current.resources.deviceKey).toBe("");
});

it("holds a picked computer through going offline, and returns to this computer only when it is removed", () => {
  let devices: readonly DeviceView[] = [mac, view(TOKYO, "Tokyo", "online")];
  const { result, rerender } = renderHook(() => useSettingsDeviceTarget(devices, TOKYO, { hold: true }));
  for (const status of ["reconnecting", "offline", "unreachable"] as const) {
    devices = [mac, view(TOKYO, "Tokyo", status)];
    rerender();
    expect(result.current.deviceKey).toBe(TOKYO);
    expect(result.current.client.device).toBe(TOKYO);
  }
  devices = [mac];
  rerender();
  expect(result.current.deviceKey).toBe("");
  expect(result.current.client).toBe(localClient);
});
