import { act, fireEvent, render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createStore } from "zustand";
import { serverInfoFor } from "../../shared/index.ts";
import { createClient } from "../client.ts";
import { DeviceScope } from "../device-scope.tsx";
import { LOCAL_DEVICE, type DeviceRead } from "../devices.ts";
import { IMAGE_RETRY_DELAYS_MS } from "../limits.ts";
import { DeviceReadsProvider } from "../read-view.ts";
import { TargetImage } from "./image.tsx";
import { TargetProse } from "./prose.tsx";

const SRC = "/api/uploads/1/refund.png";
const TRIES = IMAGE_RETRY_DELAYS_MS.length + 1;
const answer = vi.fn<(...args: Parameters<typeof fetch>) => Promise<Response>>();
const is = (status: DeviceRead["status"]) => new Map<string, DeviceRead>([[LOCAL_DEVICE, { status, lastOnlineAt: 1, writable: true }]]);
const offline = () => Response.json({ error: "Offline", code: "device_offline" }, { status: 502 });
const missing = () => Response.json({ error: "Not found", code: "not_found" }, { status: 404 });

beforeEach(() => {
  vi.useFakeTimers();
  answer.mockReset().mockImplementation(async () => offline());
  vi.stubGlobal("fetch", answer);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const frame = () => document.querySelector<HTMLElement>(".t-image")!;
const img = () => document.querySelector("img");
const state = () => frame().dataset["state"];
const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const fail = async () => {
  fireEvent.error(img()!);
  await pass(0);
};
/** Fails every try until the picture gives up, and says how many there were. */
async function giveUp() {
  const seen = new Set<Element>();
  for (let i = 0; i < 20 && state() !== "failed"; i++) {
    if (img()) {
      seen.add(img()!);
      await fail();
    }
    await pass(Math.max(...IMAGE_RETRY_DELAYS_MS));
  }
  return seen.size;
}

function show(props: Partial<React.ComponentProps<typeof TargetImage>> = {}, status: DeviceRead["status"] = "online") {
  const open = vi.fn();
  const reads = createStore(() => is(status));
  const client = createClient(null);
  const server = serverInfoFor("darwin");
  const view = (over: typeof props) => (
    <DeviceReadsProvider value={reads}>
      <DeviceScope client={client} server={server}><TargetImage src={SRC} alt="refund.png" onOpen={open} {...props} {...over} /></DeviceScope>
    </DeviceReadsProvider>
  );
  const { rerender } = render(view({}));
  return { open, reads, change: (over: typeof props) => rerender(view(over)) };
}

it("has a frame without a word while it loads, and the same frame once it shows", () => {
  const { open } = show();
  const first = frame();
  expect(first).toHaveAttribute("data-state", "loading");
  expect(first).toHaveTextContent(/^$/);
  expect(screen.getByRole("button", { name: "refund.png" })).toBe(first);
  fireEvent.load(img()!);
  expect(state()).toBe("ready");
  expect(frame()).toBe(first);
  fireEvent.click(first);
  expect(open).toHaveBeenCalledTimes(1);
});

it.each([["reply", true], ["own", true], ["question", true], ["small", false], ["thumb", false]] as const)("keeps the frame of %s when it fails, with an icon and words only where they fit", async (size, hasWords) => {
  show({ size });
  const first = frame();
  await giveUp();
  expect(frame()).toBe(first);
  expect(first).toHaveAttribute("data-size", size);
  expect(first.querySelectorAll("svg")).toHaveLength(1);
  expect(first).toHaveTextContent(hasWords ? /^Can’t open$/ : /^$/);
  expect(first).toHaveAttribute("title", "Can’t open refund.png");
  expect(first).toHaveAccessibleName("Can’t open refund.png. Try again");
});

it("tries a short failure again by itself, without a word", async () => {
  show();
  const first = img();
  await fail();
  expect(state()).toBe("loading");
  expect(frame()).toHaveTextContent(/^$/);
  expect(img()).toBeNull();
  await pass(IMAGE_RETRY_DELAYS_MS[0]! - 1);
  expect(img()).toBeNull();
  await pass(1);
  expect(img()).not.toBe(first);
  fireEvent.load(img()!);
  expect(state()).toBe("ready");
});

it("gives up after a few tries and asks nothing more", async () => {
  show();
  expect(await giveUp()).toBe(TRIES);
  expect(answer).toHaveBeenCalledTimes(TRIES);
  await pass(3_600_000);
  expect(state()).toBe("failed");
  expect(img()).toBeNull();
  expect(answer).toHaveBeenCalledTimes(TRIES);
});

it("tries once more for a press, and opens the picture only when it shows", async () => {
  const { open } = show();
  await giveUp();
  fireEvent.click(frame());
  expect(state()).toBe("again");
  await fail();
  expect(state()).toBe("failed");
  fireEvent.click(frame());
  fireEvent.load(img()!);
  expect(state()).toBe("ready");
  expect(open).not.toHaveBeenCalled();
  fireEvent.click(frame());
  expect(open).toHaveBeenCalledTimes(1);
});

it("tries again for a press where nothing opens it, without following a link around it", async () => {
  show({ onOpen: undefined });
  expect(screen.queryByRole("button")).toBeNull();
  await giveUp();
  expect(fireEvent.click(screen.getByRole("button"))).toBe(false);
  expect(img()).not.toBeNull();
});

it("does not ask again for a file that is gone", async () => {
  answer.mockImplementation(async () => missing());
  const { reads } = show();
  await fail();
  expect(state()).toBe("failed");
  expect(screen.queryByRole("button")).toBeNull();
  expect(screen.getByRole("img", { name: "Can’t open refund.png" })).toBe(frame());
  act(() => reads.setState(is("offline"), true));
  act(() => reads.setState(is("online"), true));
  fireEvent(window, new Event("online"));
  await pass(3_600_000);
  expect(img()).toBeNull();
  expect(answer).toHaveBeenCalledTimes(1);
});

it("waits for a computer that is offline, and tries again once it is back", async () => {
  const { reads } = show({}, "offline");
  await fail();
  expect(state()).toBe("failed");
  await pass(3_600_000);
  expect(answer).not.toHaveBeenCalled();
  act(() => reads.setState(is("online"), true));
  fireEvent.load(img()!);
  expect(state()).toBe("ready");
});

it("tries again when the network is back", async () => {
  show();
  await giveUp();
  fireEvent(window, new Event("online"));
  expect(img()).not.toBeNull();
});

it("does not ask again for a picture that this window holds itself", async () => {
  show({ src: "blob:http://localhost/1", size: "thumb" });
  await fail();
  expect(state()).toBe("failed");
  expect(answer).not.toHaveBeenCalled();
});

it("starts over when its address changes, whatever the old one still answers", async () => {
  const { change } = show();
  let late!: (response: Response) => void;
  answer.mockImplementation(() => new Promise((resolve) => { late = resolve; }));
  fireEvent.error(img()!);
  change({ src: "/api/uploads/2/refund.png" });
  expect(state()).toBe("loading");
  expect(img()).toHaveAttribute("src", "/api/uploads/2/refund.png");
  late(missing());
  await pass(60_000);
  expect(state()).toBe("loading");
  answer.mockImplementation(async () => offline());
  expect(await giveUp()).toBe(TRIES);
  change({ src: "/api/uploads/3/refund.png" });
  expect(state()).toBe("loading");
});

it.each(["button", "link"] as const)("keeps the %s active when the cover exhausts its retries", async role => {
  const open = vi.fn();
  const text = `See [Read report ![cover](${SRC})](https://example.org/report).`;
  render(<TargetProse text={text} opens={({ kind }) => role === "button" && kind === "link" ? open : undefined} />);
  const link = screen.getByRole(role, { name: /Read report/ });
  expect(await giveUp()).toBe(TRIES);
  expect(link.querySelector("button, a")).toBeNull();
  vi.useRealTimers();
  const user = userEvent.setup();
  await user.tab();
  expect(link).toHaveFocus();
  await user.keyboard("{Enter}");
  expect(state()).toBe("failed");
  expect(fireEvent.click(frame(), { detail: 1 })).toBe(true);
  expect(state()).toBe("failed");
  expect(link).not.toHaveAccessibleName(/Try again/);
  expect(open).toHaveBeenCalledTimes(role === "button" ? 2 : 0);
});
