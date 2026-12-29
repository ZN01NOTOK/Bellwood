import { afterEach, expect, it, vi } from "vitest";
import { PANEL_TABS_MAX } from "../../../limits.ts";
import { activate, Place, newList, ownerOf, readLists, remove, replaceDraft, saveLists } from "./list.ts";

afterEach(() => { sessionStorage.clear(); vi.restoreAllMocks(); });

it("preserves every open place and accepts the overflow tab only after one is closed", () => {
  const list = newList("here", 1, 20);
  const first = new Place();
  activate(list, "files", first);
  for (let i = 1; i < PANEL_TABS_MAX; i++) activate(list, "w:" + i);
  expect(activate(list, "draft")).toBe(false);
  expect(activate(list, "files")).toBe(true);
  expect(list.tabs.get("files")).toBe(first);
  remove(list, "w:1");
  expect(activate(list, "draft")).toBe(true);
  activate(list, "files");
  replaceDraft(list, 500);
  expect(list.recent.slice(0, 2)).toEqual(["files", "w:500"]);
  expect([...list.tabs.keys()].at(-1)).toBe("w:500");
  remove(list, "w:500");
  replaceDraft(list, 501);
  expect(list.tabs.has("w:501")).toBe(false);
});

it("keeps only portable keys under their original owner and detects failed writes", () => {
  const list = newList("there", 1, 20);
  for (const key of ["terminal", "f:private", "p:memory", "draft"]) activate(list, key);
  const owner = ownerOf("there", 1, 20);
  const all = new Map([[owner, list]]);
  expect(saveLists(all)).toBe(true);
  expect(readLists().get(owner)?.recent).toEqual(["draft", "p:memory", "terminal"]);
  expect(readLists().has(ownerOf("there", 1, 21))).toBe(false);
  expect(readLists().has(ownerOf("here", 1, 20))).toBe(false);
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("full"); });
  expect(saveLists(all)).toBe(false);
});
