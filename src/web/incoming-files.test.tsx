import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App.tsx";
import { resetAutoReloadForTests } from "./auto-reload.ts";
import { queryClient, resetQueryClient } from "./query-client.ts";
import { FIRST, OTHER, REPLACED, WORKER, fleet, hear, paired, serve, settle, type Project, type World } from "./test-fleet.ts";
import { OSAKA, SELF, TOKYO, device } from "./test-reads.ts";
import { FakeWebSocket, fakeDropData, fakeFileEntry, fakeFolderEntry, installFakeWebSocket, makeAttachment } from "./test-utils.ts";

/** Names of the files whose upload has started, over every world served. */
let uploaded: string[];

const all = <T extends Element>(selector: string) => [...document.querySelectorAll<T>(selector)];
const last = <T extends Element>(selector: string) => all<T>(selector).at(-1)!;
const composer = () => last<HTMLTextAreaElement>('textarea[aria-label="Message"]');
const input = () => last<HTMLInputElement>('input[aria-label="Choose files"]');
const press = (label: string) => fireEvent.click(last(`button[aria-label="${label}"]`));
const staged = () => all('button[aria-label^="Remove "][aria-label$=".txt"]').map((button) => button.getAttribute("aria-label")!.slice("Remove ".length));
const errors = () => all('[role="alert"]').map((alert) => alert.textContent);
const show = (text: string) => fireEvent.click(all("button").find((button) => button.textContent?.includes(text))!);

const serveFiles = (world: World) => serve(world, (name) => {
  uploaded.push(name!);
  return { status: 200, body: makeAttachment({ id: name!, name: name! }) };
});
async function open(world: World, hash: string) {
  window.history.replaceState(null, "", `/${hash}`);
  serveFiles(world);
  render(<QueryClientProvider client={queryClient}><App /></QueryClientProvider>);
  await waitFor(() => expect(composer()).toBeEnabled());
  await settle();
}
async function change(world: World) {
  serveFiles(world);
  await hear(world);
}

const file = (name: string) => new File(["x"], name, { type: "text/plain" });
/** Files the browser hands over only when the function returned is called. */
type Start = (name: string, broken?: boolean) => () => void;
const inFolder = (add: (data: ReturnType<typeof fakeDropData>) => void): Start => (name, broken) => {
  const folder = fakeFolderEntry("folder", [fakeFileEntry(file(name))], { broken }) as FileSystemDirectoryEntry;
  let give!: () => void;
  const given = new Promise<void>((resolve) => { give = resolve; });
  const createReader = () => {
    const reader = folder.createReader();
    return { readEntries: (...answer: Parameters<typeof reader.readEntries>) => void given.then(() => reader.readEntries(...answer)) };
  };
  add(fakeDropData([{ ...folder, createReader } as FileSystemEntry]));
  return give;
};
const ways = {
  "dropped in a folder": inFolder((dataTransfer) => fireEvent.drop(composer(), { dataTransfer })),
  "pasted in a folder": inFolder((clipboardData) => fireEvent.paste(composer(), { clipboardData })),
  // The dialog answers the input it was opened from, wherever that is by then.
  "chosen in a dialog": (name) => {
    let from: HTMLInputElement | undefined;
    input().addEventListener("click", (event) => { from = event.currentTarget as HTMLInputElement; }, { once: true });
    press("Add files");
    return () => fireEvent.change(from!, { target: { files: [file(name)] } });
  },
} satisfies Record<string, Start>;
type Way = keyof typeof ways;
const WAYS = Object.keys(ways) as Way[];
const FOLDERS = WAYS.filter((way) => way !== "chosen in a dialog");

async function hand(give: () => void) {
  give();
  await settle();
}
async function add(name: string) {
  fireEvent.change(input(), { target: { files: [file(name)] } });
  await settle();
}

const here = (...local: Project[]): World => ({ local });
const there = (...tokyo: Project[]) => fleet({ tokyo });
const openSideChat = async () => { press("Side chat"); await settle(); };
const places = {
  "a conversation": { world: here, hash: "#/c/1" },
  "a conversation on another computer": { world: there, hash: `#/d/${TOKYO}/c/1` },
  "a side chat": { world: here, hash: "#/c/1", prepare: openSideChat },
  "a Worker's conversation": { world: here, hash: `#/w/${FIRST.conversation + WORKER}` },
} satisfies Record<string, { world: (...projects: Project[]) => World; hash: string; prepare?: () => Promise<void> }>;
type Place = keyof typeof places;
const PLACES = Object.keys(places) as Place[];
const placeOf = (place: Place) => ({ prepare: async () => {}, ...places[place] });

beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
  installFakeWebSocket();
  uploaded = [];
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: false, media: query, addEventListener: () => {}, removeEventListener: () => {} }));
});
afterEach(() => {
  cleanup();
  resetAutoReloadForTests();
  resetQueryClient();
  vi.unstubAllGlobals();
});

describe.each(PLACES)("files for %s", (place) => {
  const { world, hash, prepare } = placeOf(place);
  const start = async (way: Way, broken = false) => {
    await open(world(FIRST, OTHER), hash);
    await prepare();
    return ways[way]("old.txt", broken);
  };

  it.each(WAYS)("%s never reach the project that replaced theirs", async (way) => {
    const give = await start(way);
    await change(world(REPLACED, OTHER));
    await prepare();
    await hand(give);
    expect([staged(), errors()]).toEqual([[], []]);
    await add("new.txt");
    expect(staged()).toEqual(["new.txt"]);
    press("Send");
    await settle();
    expect(uploaded).toEqual(["new.txt"]);
  });

  it.each(WAYS)("%s leave alone what the next project was given first", async (way) => {
    const give = await start(way);
    await change(world(REPLACED, OTHER));
    await prepare();
    await add("new.txt");
    await hand(give);
    expect([staged(), errors()]).toEqual([["new.txt"], []]);
  });

  it.each(WAYS)("%s join what was added meanwhile, whatever happens to other projects", async (way) => {
    const give = await start(way);
    await change(world(FIRST, { ...OTHER, createdAt: 99 }));
    await add("new.txt");
    await change(world(FIRST));
    await hand(give);
    expect([staged(), errors()]).toEqual([["new.txt", "old.txt"], []]);
    press("Send");
    await settle();
    expect(uploaded).toEqual(["new.txt", "old.txt"]);
  });

  it("say why a folder was skipped, but not to the next project", async () => {
    await hand(await start("dropped in a folder", true));
    expect(errors()).toEqual([expect.stringContaining("Couldn't read folder")]);
    const give = ways["dropped in a folder"]("old.txt", true);
    await change(world(REPLACED, OTHER));
    await prepare();
    await hand(give);
    expect(errors()).toEqual([]);
  });
});

describe.each<[string, World]>([
  ["that computer is reinstalled", fleet({ devices: paired("d") })],
  ["that computer is no longer paired", fleet({ devices: [device(SELF), device(OSAKA)] })],
  ["another account signs in", fleet({ account: "b" })],
])("once %s", (_how, after) => {
  it.each(WAYS)("files %s are not taken in, also when it is back", async (way) => {
    await open(fleet(), `#/d/${TOKYO}/c/1`);
    const give = ways[way]("old.txt");
    await change(after);
    await change(fleet({ devices: after.devices ?? paired(), account: after.account ?? "a" }));
    await hand(give);
    expect([staged(), errors()]).toEqual([[], []]);
  });
});

it.each(WAYS)("files %s are kept while their computer is away", async (way) => {
  await open(fleet(), `#/d/${TOKYO}/c/1`);
  const [early, late] = [ways[way]("early.txt"), way === "chosen in a dialog" ? undefined : ways[way]("late.txt")];
  act(() => FakeWebSocket.instances.filter((ws) => ws.readyState === 1 && ws.url.includes(TOKYO)).forEach((ws) => ws.drop()));
  await hand(early);
  await hear(fleet());
  if (late) await hand(late);
  expect(staged()).toEqual(late ? ["early.txt", "late.txt"] : ["early.txt"]);
});

it.each(FOLDERS)("files %s go to the conversation they were given to, not to the one on screen", async (way) => {
  await open(here(FIRST, OTHER), "#/c/1");
  const give = ways[way]("old.txt");
  show(OTHER.name);
  await settle();
  await add("other.txt");
  await hand(give);
  expect(staged()).toEqual(["other.txt"]);
  show(FIRST.name);
  await settle();
  expect(staged()).toEqual(["old.txt"]);
});

it.each(WAYS)("files %s for a side chat go with it when it is closed unsent", async (way) => {
  await open(here(FIRST), "#/c/1");
  await openSideChat();
  const give = ways[way]("old.txt");
  fireEvent.click(last('button[aria-label^="Back to"]'));
  await settle();
  await openSideChat();
  await hand(give);
  expect([staged(), errors()]).toEqual([[], []]);
});

it.each(WAYS)("files %s for Router stay when a project ends, as those already there do", async (way) => {
  await open(here(FIRST, OTHER), "#/router");
  await add("first.txt");
  const give = ways[way]("old.txt");
  await change(here(REPLACED, OTHER));
  await hand(give);
  expect([staged(), errors()]).toEqual([["first.txt", "old.txt"], []]);
});
