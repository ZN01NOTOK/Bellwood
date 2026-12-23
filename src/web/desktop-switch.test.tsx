import { act, render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AUTO_RELOAD_MAX_DRAFT_BYTES, AUTO_RELOAD_MAX_DRAFTS } from "../shared/index.ts";
import { DRAFTS_STORAGE_KEY, resetAutoReloadForTests, takeRestoredDraft } from "./auto-reload.ts";
import { localClient } from "./client.ts";
import { setDecisionDraft } from "./decision-drafts.ts";
import type { DesktopLook } from "./desktop-start.ts";
import { useDesktopSwitch, useUnsentCheck } from "./desktop-switch.ts";
import type { DeviceView } from "./devices.ts";
import { registerLeaveCheck } from "./leave-checks.ts";
import { ACCOUNT_QUERY_KEY, queryClient } from "./query-client.ts";
import { leaveAnswered, UnsavedGuardProvider, useRegisterUnsaved } from "./unsaved-guard.tsx";
import { useDraftStore, useStagingStore, type IncomingFiles } from "./upload.ts";

const KEY = "agent-hub.desktopProgress.v1";
const NO_DEVICES: DeviceView[] = [];

let drafts!: ReturnType<typeof useDraftStore<string>>;
let staging!: ReturnType<typeof useStagingStore<string>>;

beforeEach(() => {
  sessionStorage.clear();
  resetAutoReloadForTests();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function Switch({ load, look = "new", isDirty = false, devices = NO_DEVICES }: { load: () => void; look?: DesktopLook; isDirty?: boolean; devices?: DeviceView[] }) {
  const { problem, switchTo } = useDesktopSwitch(load);
  staging = useStagingStore<string>();
  drafts = useDraftStore<string>();
  useRegisterUnsaved(isDirty);
  useUnsentCheck(devices);
  return (
    <>
      <button onClick={() => switchTo(look)}>Go</button>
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
  return { ...view, load, press, problem: () => screen.getByRole("alert", { hidden: true }).textContent };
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

describe.each([["new", null], ["legacy", "new"]] as const)("a folder that is still read, on the way to %s", (look, before) => {
  const READING = "A folder is still being added. Try again when it is done.";
  type Read = Awaited<Exclude<IncomingFiles, File[]>>;
  const hand = (key: string) => {
    let settle!: { done: (files: File[]) => Promise<void>; fail: () => Promise<void> };
    const read = new Promise<Read>((resolve, reject) => {
      settle = { done: (files) => act(async () => resolve({ files, skipped: [] })), fail: () => act(async () => reject(new Error("gone"))) };
    });
    act(() => staging.of(key).add(read));
    return settle;
  };
  beforeEach(() => { if (before !== null) sessionStorage.setItem(KEY, before); });

  it("waits for the last one, and goes when none held anything", async () => {
    const { load, press, problem } = boot({ look });
    const [first, second] = [hand("a"), hand("b")];
    await first.done([]);
    await press("Go");
    expect([load.mock.calls.length, sessionStorage.getItem(KEY), problem()]).toEqual([0, before, READING]);
    await second.fail();
    await press("Go");
    expect([load.mock.calls.length, problem()]).toEqual([1, ""]);
  });

  it("goes once the conversation it was for ended, which takes nothing in later", async () => {
    const { load, press, problem } = boot({ look });
    const ended = hand("a");
    const kept = hand("b");
    act(() => staging.retain((key) => key === "b"));
    await press("Go");
    expect(problem()).toBe(READING);
    await kept.done([]);
    await press("Go");
    expect(load).toHaveBeenCalledTimes(1);
    await ended.done([new File(["x"], "late.txt")]);
    expect(staging.of("a").files).toEqual([]);
    await press("Go");
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("stays after Discard when it was handed over while the question was open", async () => {
    const { load, press, problem } = boot({ look, isDirty: true });
    await press("Go");
    const late = hand("a");
    await press("Discard");
    expect([load.mock.calls.length, sessionStorage.getItem(KEY), problem()]).toEqual([0, before, READING]);
    await late.done([new File(["x"], "late.txt")]);
    await press("Go");
    expect([load.mock.calls.length, problem()]).toEqual([0, "Send or remove the attached files first."]);
  });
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

describe("what is typed in a composer", () => {
  const TOO_MUCH = "This window can't keep your unsent text. Send or shorten it first.";
  const LONG = "Typed ".repeat(2_000);
  const type = (key: string, text: string) => act(() => drafts.of(key).set(text));
  const refuse = (key: string) => {
    const write = Storage.prototype.setItem;
    return vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, name: string, value: string) {
      if (name === key) throw new DOMException("full", "QuotaExceededError");
      write.call(this, name, value);
    });
  };
  /** Refuses the first `times` writes of the drafts, and lists what was written or tried. */
  const watchWrites = (times = 0) => {
    const writes: string[] = [];
    const write = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, name: string, value: string) {
      writes.push(name);
      if (name === DRAFTS_STORAGE_KEY && writes.filter((one) => one === name).length <= times) throw new DOMException("full", "QuotaExceededError");
      write.call(this, name, value);
    });
    return writes;
  };
  const asks = () => screen.queryByRole("dialog") !== null;
  /** Leaves room for the choice, and for no draft. */
  const fill = () => {
    for (let size = 6_000_000; size > 0; size -= 256) {
      try {
        return sessionStorage.setItem("filler", "x".repeat(size));
      } catch {
      }
    }
  };
  /** What a new page hands to the composers. */
  const afterLoad = (...keys: string[]) => {
    resetAutoReloadForTests();
    return keys.map((key) => takeRestoredDraft(key)?.text ?? null);
  };

  describe.each([["new", null], ["legacy", "new"]] as const)("on the way to %s", (look, before) => {
    beforeEach(() => { if (before !== null) sessionStorage.setItem(KEY, before); });

    it("is there on the page that loads", async () => {
      const { load, press } = boot({ look });
      type("1", LONG);
      await press("Go");
      expect([load.mock.calls.length, afterLoad("1")[0] === LONG]).toEqual([1, true]);
    });

    it.each([
      ["is full", fill, () => sessionStorage.removeItem("filler")],
      ["refuses drafts only", () => refuse(DRAFTS_STORAGE_KEY), () => vi.restoreAllMocks()],
    ] as const)("stays with the text and the choice while storage %s, and goes once it does not", async (_, block, free) => {
      const { load, press, problem } = boot({ look });
      type("1", LONG);
      block();
      await press("Go");
      expect([load.mock.calls.length, sessionStorage.getItem(KEY), problem(), drafts.of("1").get() === LONG]).toEqual([0, before, TOO_MUCH, true]);
      free();
      await press("Go");
      expect([load.mock.calls.length, problem(), afterLoad("1")[0] === LONG]).toEqual([1, "", true]);
    });
  });

  describe.each([["new", null], ["legacy", "new"]] as const)("with an unsaved form on the way to %s", (look, before) => {
    beforeEach(() => { if (before !== null) sessionStorage.setItem(KEY, before); });

    it("never goes on the press that was refused, and the next one asks", async () => {
      const { load, press, problem } = boot({ look, isDirty: true });
      type("1", LONG);
      const writes = watchWrites(1);
      await press("Go");
      expect([load.mock.calls.length, sessionStorage.getItem(KEY), problem(), asks(), writes]).toEqual([0, before, TOO_MUCH, false, [DRAFTS_STORAGE_KEY]]);
      await press("Go");
      expect([load.mock.calls.length, sessionStorage.getItem(KEY), problem(), asks()]).toEqual([0, before, "", true]);
      await press("Discard");
      expect([load.mock.calls, afterLoad("1")[0] === LONG]).toEqual([[[true]], true]);
    });

    it("looks at the drafts again after the answer, and asks again after a refusal", async () => {
      const { load, press, problem } = boot({ look, isDirty: true });
      type("1", LONG);
      await press("Go");
      const refused = refuse(DRAFTS_STORAGE_KEY);
      await press("Discard");
      expect([load.mock.calls.length, sessionStorage.getItem(KEY), problem(), drafts.of("1").get() === LONG]).toEqual([0, before, TOO_MUCH, true]);
      refused.mockRestore();
      await press("Go");
      expect([load.mock.calls.length, asks()]).toEqual([0, true]);
      await press("Keep editing");
      expect([load.mock.calls.length, sessionStorage.getItem(KEY), asks()]).toEqual([0, before, false]);
    });
  });

  it.each(["sending", "sign-in"] as const)("never goes past the question because %s ended during the press", async (reason) => {
    const answers = [true];
    const release = registerLeaveCheck(reason, () => answers.pop() ?? false);
    const { load, press, problem } = boot({ isDirty: true });
    await press("Go");
    release();
    expect([load.mock.calls.length, sessionStorage.getItem(KEY), problem() === "", asks()]).toEqual([0, null, false, false]);
  });

  it("stores the drafts once for a press, and once more after a question", async () => {
    const quiet = boot();
    type("1", "Typed");
    const writes = watchWrites();
    await quiet.press("Go");
    // Nothing was asked, so the browser keeps its own question.
    expect([writes, quiet.load.mock.calls]).toEqual([[DRAFTS_STORAGE_KEY, KEY], [[false]]]);
    quiet.unmount();
    const asked = boot({ isDirty: true });
    type("1", "Typed");
    writes.length = 0;
    await asked.press("Go");
    expect(writes).toEqual([DRAFTS_STORAGE_KEY]);
    await asked.press("Discard");
    expect([writes, asked.load.mock.calls]).toEqual([[DRAFTS_STORAGE_KEY, DRAFTS_STORAGE_KEY, KEY], [[true]]]);
  });

  it("stays while there are more drafts than a page takes back, and goes with all of the rest", async () => {
    const { load, press, problem } = boot();
    const keys = Array.from({ length: AUTO_RELOAD_MAX_DRAFTS + 1 }, (_, i) => String(i + 1));
    for (const key of keys) type(key, `Draft ${key}`);
    await press("Go");
    expect([load.mock.calls.length, sessionStorage.getItem(KEY), problem()]).toEqual([0, null, TOO_MUCH]);
    type(keys.pop()!, "");
    await press("Go");
    expect(load).toHaveBeenCalledTimes(1);
    expect(afterLoad(...keys)).toEqual(keys.map((key) => `Draft ${key}`));
  });

  it("never loads with a draft that the next page would find too long", async () => {
    const { load, press } = boot();
    type("2", "Short");
    // The page that reads a draft counts a little more than the one that writes it, so the edge is tried from both sides.
    for (const spare of [0, 60, 80, 100, 120, 140, 160, 180, 300]) {
      load.mockClear();
      const text = "x".repeat(AUTO_RELOAD_MAX_DRAFT_BYTES - spare);
      type("1", text);
      await press("Go");
      const kept = JSON.parse(sessionStorage.getItem(DRAFTS_STORAGE_KEY)!).drafts.length;
      if (load.mock.calls.length > 0) expect([spare, kept]).toEqual([spare, 2]);
      expect(drafts.of("1").get() === text).toBe(true);
    }
    expect(load).toHaveBeenCalledTimes(1);
    expect(afterLoad("1", "2").map((text) => text?.length)).toEqual([AUTO_RELOAD_MAX_DRAFT_BYTES - 300, 5]);
  });

  it("does not take what an earlier page stored for what is typed now", async () => {
    sessionStorage.setItem(DRAFTS_STORAGE_KEY, JSON.stringify({ drafts: [{ key: "1", text: "Earlier", pick: null, target: null, savedAt: Date.now() - 1_000 }] }));
    const { load, press, problem } = boot();
    expect(drafts.of("1").get()).toBe("Earlier");
    type("1", "Later");
    refuse(DRAFTS_STORAGE_KEY);
    await press("Go");
    expect([load.mock.calls.length, problem(), drafts.of("1").get()]).toEqual([0, TOO_MUCH, "Later"]);
  });

  it("stays on screen when only the choice does not stick, and is not lost to a later try", async () => {
    const { load, press, problem } = boot();
    type("1", LONG);
    const refused = refuse(KEY);
    await press("Go");
    expect([load.mock.calls.length, problem(), drafts.of("1").get() === LONG]).toEqual([0, "This window can't save the choice, so nothing changed.", true]);
    refused.mockRestore();
    await press("Go");
    expect([load.mock.calls.length, afterLoad("1")[0] === LONG]).toEqual([1, true]);
  });

  it("says so before it asks about other edits", async () => {
    const { press, problem } = boot({ isDirty: true });
    type("1", LONG);
    refuse(DRAFTS_STORAGE_KEY);
    await press("Go");
    expect([problem(), screen.queryByRole("dialog")]).toEqual([TOO_MUCH, null]);
  });
});
