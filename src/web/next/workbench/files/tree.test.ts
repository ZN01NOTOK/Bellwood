import { describe, expect, it } from "vitest";
import type { ProjectDirPage, ProjectFileEntry } from "../../../../shared/index.ts";
import { PROJECT_FILES_EXPANDED_MAX } from "../../../limits.ts";
import { makeFolder } from "../../../test-utils.ts";
import type { ProjectLayer } from "../../../useProjectFiles.ts";
import { hitRows, openPlaces, toggleFolder, treeRoots, treeRows } from "./tree.ts";

const entry = (relPath: string, kind: "dir" | "file" = "file"): ProjectFileEntry =>
  ({ name: relPath.split("/").at(-1)!, relPath, kind, size: kind === "file" ? 1 : null, mtimeMs: 1, mime: null, previewKind: kind === "file" ? "markdown" : null });
const layer = (folderId: number, relPath: string, entries: ProjectFileEntry[], over: Partial<ProjectDirPage> = {}): ProjectLayer =>
  ({ page: { pmId: 1, folderId, relPath, entries, truncated: false, nextCursor: null, ...over }, failed: false, reading: false });
const waiting: ProjectLayer = { page: undefined, failed: false, reading: true };
const failed: ProjectLayer = { page: undefined, failed: true, reading: false };
const one = treeRoots([makeFolder({ id: 7, path: "/work/app" })]);
const two = treeRoots([makeFolder({ id: 8, path: "/work/docs", isMain: false }), makeFolder({ id: 7, path: "/work/app" })]);
const brief = (rows: ReturnType<typeof treeRows>) => rows.map(({ kind, depth, name }) => `${"  ".repeat(depth)}${kind === "folder" ? "+" : kind === "file" ? "" : kind === "failed" ? "?" : "!"}${name}`);

describe("the folders at the top", () => {
  it("puts the main one first and tells equal names apart by their paths", () => {
    expect(two.map(({ id, name }) => [id, name])).toEqual([[7, "app"], [8, "docs"]]);
    const same = treeRoots([makeFolder({ id: 1, path: "/a/app" }), makeFolder({ id: 2, path: "C:\\b\\app", isMain: false }), makeFolder({ id: 3, path: "/c/site", isMain: false })]);
    expect(same.map(({ name }) => name)).toEqual(["/a/app", "C:\\b\\app", "site"]);
  });
});

describe("opening and closing", () => {
  it("keeps what was open inside a folder that is closed for a while", () => {
    const open = toggleFolder(toggleFolder(["7:"], "7:src"), "7:src/web");
    const closed = toggleFolder(open, "7:src");
    expect(openPlaces(one, closed).map(({ key }) => key)).toEqual(["7:"]);
    expect(openPlaces(one, toggleFolder(closed, "7:src")).map(({ key }) => key).toSorted()).toEqual(["7:", "7:src", "7:src/web"]);
  });

  it("closes the oldest past the limit, but never a folder around the new one", () => {
    const full = ["7:", "7:deep", "7:old", ...Array.from({ length: PROJECT_FILES_EXPANDED_MAX - 3 }, (_, i) => `7:n${i}`)];
    const next = toggleFolder(full, "7:deep/inner");
    expect(next).toHaveLength(PROJECT_FILES_EXPANDED_MAX);
    expect(next).toEqual(expect.arrayContaining(["7:", "7:deep", "7:deep/inner"]));
    expect(next).not.toContain("7:old");
  });

  it("takes no folder for the parent of one whose name only begins the same", () => {
    const full = ["7:ab", ...Array.from({ length: PROJECT_FILES_EXPANDED_MAX - 1 }, (_, i) => `7:n${i}`)];
    expect(toggleFolder(full, "7:abc")).not.toContain("7:ab");
  });

  it("asks only for folders of the project that are on screen", () => {
    expect(openPlaces(two, ["7:src/web", "8:", "9:"]).map(({ folderId, relPath }) => [folderId, relPath])).toEqual([[8, ""]]);
    expect(openPlaces(one, []).map(({ key }) => key)).toEqual(["7:"]);
  });
});

describe("the lines of the tree", () => {
  it("lists one folder without a line of its own, and opens the rest in place", () => {
    const layers = new Map([["7:", layer(7, "", [entry("src", "dir"), entry("README.md")])], ["7:src", layer(7, "src", [entry("src/a.md")])]]);
    expect(brief(treeRows(one, layers))).toEqual(["+src", "  a.md", "README.md"]);
  });

  it("gives each of several folders a line, open or not", () => {
    const rows = treeRows(two, new Map([["8:", layer(8, "", [entry("guide.md")])]]));
    expect(brief(rows)).toEqual(["+app", "+docs", "  guide.md"]);
    expect(rows.map((row) => row.kind === "folder" && row.isOpen)).toEqual([false, true, false]);
  });

  it("marks a folder that is read for the first time, and not one that is only checked again", () => {
    const top = layer(7, "", [entry("a", "dir"), entry("b", "dir")]);
    const rows = treeRows(one, new Map([["7:", top], ["7:a", waiting], ["7:b", { ...layer(7, "b", [entry("b/x.md")]), reading: true }]]));
    expect(rows.map((row) => row.kind === "folder" && row.isReading)).toEqual([true, false, false]);
  });

  it("says under the folder that it is empty, not listed in full or could not be read", () => {
    const top = layer(7, "", [entry("a", "dir"), entry("b", "dir"), entry("c", "dir")]);
    const layers = new Map([["7:", top], ["7:a", layer(7, "a", [])], ["7:b", failed], ["7:c", layer(7, "c", [entry("c/x.md")], { truncated: true })]]);
    expect(brief(treeRows(one, layers))).toEqual(["+a", "  !This folder is empty", "+b", "  ?Can’t open b", "+c", "  x.md", "  !Only the first 1 are shown"]);
  });

  it("keeps the line of a failed folder while it is read again, without a second mark on the folder", () => {
    const rows = treeRows(two, new Map([["8:", { ...failed, reading: true }]]));
    expect(brief(rows)).toEqual(["+app", "+docs", "  ?Can’t open docs"]);
    expect(rows[1]).toMatchObject({ kind: "folder", isReading: false });
    expect(rows[2]).toMatchObject({ kind: "failed", isBusy: true, place: { folderId: 8, relPath: "" } });
  });

  it("gives every line a key of its own", () => {
    const keys = treeRows(two, new Map([["7:", layer(7, "", [entry("a.md")])], ["8:", layer(8, "", [entry("a.md"), entry("note:7", "dir")])]])).map(({ key }) => key);
    expect(new Set(keys).size).toBe(keys.length);
  });
});

describe("what a search found", () => {
  const hit = (folderId: number, relPath: string) => ({ folderId, relPath, name: relPath.split("/").at(-1)!, size: 1, mtimeMs: 1, mime: "text/markdown", previewKind: "markdown" as const });

  it("shows paths, with the folder in front when there are several", () => {
    expect(brief(hitRows(one, [hit(7, "src/a.md")], false))).toEqual(["src/a.md"]);
    expect(brief(hitRows(two, [hit(7, "a.md"), hit(8, "x/a.md"), hit(9, "gone.md")], false))).toEqual(["app/a.md", "docs/x/a.md"]);
  });

  it("says how many there are when the search stopped early", () => {
    expect(brief(hitRows(one, [hit(7, "a.md"), hit(7, "b.md")], true))).toEqual(["a.md", "b.md", "!Only the first 2 are shown"]);
    expect(hitRows(one, [], true)).toEqual([]);
  });
});
