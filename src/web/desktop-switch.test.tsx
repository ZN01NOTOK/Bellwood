import { act, render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { localClient } from "./client.ts";
import { setDecisionDraft } from "./decision-drafts.ts";
import { useDesktopSwitch, useUnsentCheck } from "./desktop-switch.ts";
import type { DeviceView } from "./devices.ts";
import { registerLeaveCheck } from "./leave-checks.ts";
import { ACCOUNT_QUERY_KEY, queryClient } from "./query-client.ts";
import { leaveAnswered, UnsavedGuardProvider, useRegisterUnsaved } from "./unsaved-guard.tsx";
import { useStagingStore } from "./upload.ts";

const KEY = "agent-hub.desktopProgress.v1";
const NO_DEVICES: DeviceView[] = [];

beforeEach(() => sessionStorage.clear());
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function Switch({ load, isDirty = false, devices = NO_DEVICES }: { load: () => void; isDirty?: boolean; devices?: DeviceView[] }) {
  const { problem, switchTo } = useDesktopSwitch(load);
  const staging = useStagingStore<string>();
  useRegisterUnsaved(isDirty);
  useUnsentCheck(devices);
  return (
    <>
      <button onClick={() => switchTo("new")}>Go</button>
      <button onClick={() => staging.of("a").add([new File(["x"], "x.txt")])}>Attach</button>
      <button onClick={() => staging.of("a").remove(staging.of("a").files[0]!.key)}>Detach</button>
      <p role="alert">{problem}</p>
    </>
  );
}

function boot(props: Partial<Parameters<typeof Switch>[0]> = {}) {
  const load = vi.fn();
  const view = render(<UnsavedGuardProvider><Switch load={load} {...props} /></UnsavedGuardProvider>);
  const press = (name: string) => userEvent.click(screen.getByRole("button", { name }));
  return { ...view, load, press, problem: () => screen.getByRole("alert").textContent };
}

it("writes the choice, then loads once", async () => {
  const { load, press, problem } = boot();
  load.mockImplementation(() => expect(sessionStorage.getItem(KEY)).toBe("new"));
  await press("Go");
  expect(load).toHaveBeenCalledTimes(1);
  expect(problem()).toBe("");
});

it("waits for a write whose result is not known, and works after it", async () => {
  let answer!: (response: Response) => void;
  vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => { answer = resolve; })));
  const { load, press, problem } = boot();
  const write = localClient.postMessage(1, {} as never).catch(() => {});
  await press("Go");
  expect(problem()).toBe("Something is still being sent. Try again when it is done.");
  expect([load.mock.calls.length, sessionStorage.getItem(KEY)]).toEqual([0, null]);
  answer(new Response("{}", { status: 400 }));
  await act(() => write);
  await press("Go");
  expect(load).toHaveBeenCalledTimes(1);
});

it("does not wait for a read", async () => {
  vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));
  const { load, press } = boot();
  void localClient.fetchState().catch(() => {});
  await press("Go");
  expect(load).toHaveBeenCalledTimes(1);
});

it("waits for a sign-in until its code runs out", async () => {
  const signIn = (expiresAt: number) => queryClient.setQueryData(ACCOUNT_QUERY_KEY, { state: "signing_in", userCode: "AB-CD", verificationUri: "https://example.test", expiresAt });
  const { load, press, problem } = boot();
  signIn(Date.now() + 60_000);
  await press("Go");
  expect(problem()).toBe("Finish or cancel the sign-in first.");
  expect(load).not.toHaveBeenCalled();
  signIn(Date.now() - 1);
  await press("Go");
  expect(load).toHaveBeenCalledTimes(1);
});

it("waits for staged files, which no load brings back", async () => {
  const { load, press, problem } = boot();
  await press("Attach");
  await press("Go");
  expect(problem()).toBe("Send or remove the attached files first.");
  expect(load).not.toHaveBeenCalled();
  await press("Detach");
  await press("Go");
  expect(load).toHaveBeenCalledTimes(1);
});

const failed = [{ state: { pending: [{ phase: "failed" }] } }] as unknown as DeviceView[];
it.each([
  ["a registered form", { isDirty: true }, () => {}],
  ["a decision note", {}, () => setDecisionDraft("ask:local:1", "Only for one release")],
  ["a message that failed to send", { devices: failed }, () => {}],
] as const)("asks once about %s and stays on Keep editing", async (_, props, prepare) => {
  const { load, press } = boot(props);
  act(() => prepare());
  await press("Go");
  await press("Keep editing");
  expect([load.mock.calls.length, sessionStorage.getItem(KEY)]).toEqual([0, null]);
  await press("Go");
  await press("Discard");
  expect(load).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("looks again for a write that began while it asked", async () => {
  const { load, press, problem } = boot({ isDirty: true });
  await press("Go");
  const release = registerLeaveCheck("sending", () => true);
  await press("Discard");
  release();
  expect(problem()).toContain("still being sent");
  expect(load).not.toHaveBeenCalled();
});

it("stays and says why when the choice does not stick", async () => {
  const { load, press, problem } = boot();
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new DOMException("full", "QuotaExceededError"); });
  await press("Go");
  expect(problem()).toBe("This window can't save the choice, so nothing changed.");
  expect(load).not.toHaveBeenCalled();
});

it("lets the browser go without a second question once the user answered", () => {
  boot({ isDirty: true });
  const isHeld = () => !window.dispatchEvent(new Event("beforeunload", { cancelable: true }));
  expect(isHeld()).toBe(true);
  leaveAnswered();
  expect(isHeld()).toBe(false);
});
