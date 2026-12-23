import { fakeDropData, fakeFileEntry, fakeFolderEntry } from "./test-utils.ts";

/** What is handed over with one folder, which the browser reads only once `give` is called. */
export function heldFolder(names: readonly string[], { broken = false } = {}): { data: ReturnType<typeof fakeDropData>; give: () => void } {
  const folder = fakeFolderEntry("folder", names.map((name) => fakeFileEntry(new File(["x"], name, { type: "text/plain" }))), { broken }) as FileSystemDirectoryEntry;
  let give!: () => void;
  const given = new Promise<void>((resolve) => { give = resolve; });
  const createReader = () => {
    const reader = folder.createReader();
    return { readEntries: (...answer: Parameters<typeof reader.readEntries>) => void given.then(() => reader.readEntries(...answer)) };
  };
  return { data: fakeDropData([{ ...folder, createReader } as FileSystemEntry]), give };
}
