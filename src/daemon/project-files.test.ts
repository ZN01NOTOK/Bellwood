import { mkdir, mkdtemp, opendir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createProjectFilesService } from "./project-files.ts";
import { FakeLedger } from "./ui-server/fake-ledger.ts";

vi.mock("node:fs/promises", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, opendir: vi.fn(fs.opendir) };
});

async function fixture(alias: boolean) {
  const home = await realpath(await mkdtemp(join(tmpdir(), "project-search-")));
  const root = join(home, "project");
  await mkdir(root);
  await writeFile(join(root, "notes.txt"), "notes");
  const folder = alias ? join(home, "alias") : root;
  if (alias) await symlink(root, folder, "junction");
  const ledger = new FakeLedger().asLedger();
  ledger.pmProjectFolders = () => [{ id: 2, projectId: 1, path: folder, isMain: true, addedAt: 0, removedAt: null }];
  const service = createProjectFilesService({ ledger, dataHome: join(home, "data"), userHome: home });
  return { root, service, close: async () => {
    await service.close();
    await rm(home, { recursive: true, force: true });
  } };
}

it("lists files relative to the canonical path of a bound folder alias", async ({ onTestFinished }) => {
  const f = await fixture(true);
  onTestFinished(f.close);
  const page = await f.service.listDir({ pmId: 1, folderId: 2, relPath: "" });
  expect(page.entries.map(e => e.relPath)).toEqual(["notes.txt"]);
});

it("returns other search hits when a child directory disappears during traversal", async ({ onTestFinished }) => {
  const f = await fixture(false);
  onTestFinished(f.close);
  const transient = join(f.root, "transient");
  await mkdir(transient);
  const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  vi.mocked(opendir).mockImplementation(async (path, options) => {
    if (path === transient) await rm(transient, { recursive: true });
    return fs.opendir(path, options);
  });
  onTestFinished(() => vi.mocked(opendir).mockRestore());
  const result = await f.service.searchFiles({ pmId: 1, folderId: 2, query: "notes" });
  expect(result.hits.map(e => e.relPath)).toEqual(["notes.txt"]);
});
