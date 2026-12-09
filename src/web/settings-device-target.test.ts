import { act, renderHook } from "@testing-library/react";
import { expect, it } from "vitest";
import type { DeviceInfo } from "../shared/index.ts";
import { localClient } from "./client.ts";
import type { DeviceView } from "./devices.ts";
import { selectableSettingsComputers, settingsComputerLabel, useSettingsDeviceTarget } from "./settings-device-target.ts";
import { initialState } from "./state.ts";

const TOKYO = "3f2b8c1e-4d5a-4b6c-9e7f-0a1b2c3d4e5f";
const OLD = "33333333-3333-4333-8333-333333333333";

function view(id: string, name: string, status: DeviceView["status"], self = false): DeviceView {
  const info: DeviceInfo = { id, name, platform: "darwin", self, online: status === "online", link: self ? "local" : "relay", fingerprint: null };
  return { key: self ? "" : id, info, state: initialState, status, lastOnlineAt: 1_000 };
}

const mac = view("a0b1c2d3-e4f5-4a6b-8c7d-9e0f1a2b3c4d", "Mac", "online", true);

it("offers only reachable computers, this one first, and only when there are two of them", () => {
  const fleet = [view(TOKYO, "Tokyo", "online"), mac, view(OLD, "Old", "reconnecting")];
  expect(selectableSettingsComputers(fleet).map((d) => d.info.name)).toEqual(["Mac", "Tokyo"]);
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
