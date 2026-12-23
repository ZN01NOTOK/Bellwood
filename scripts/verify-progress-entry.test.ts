import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { REPO_ROOT } from "./stage-runtime-common.ts";
import { PROGRESS_ENTRY_MARKS, progressEntryFiles } from "./verify-progress-entry.ts";

it("finds the way into the unfinished desktop in any built script, by words that the source still uses", () => {
  const source = ["src/web/desktop-start.ts", "src/web/next/frame.tsx", "src/web/App.tsx"].map((file) => readFileSync(join(REPO_ROOT, file), "utf8")).join("\n");
  for (const mark of PROGRESS_ENTRY_MARKS) expect(source).toContain(mark);

  const dist = mkdtempSync(join(tmpdir(), "bellwood-progress-entry-"));
  try {
    mkdirSync(join(dist, "assets"));
    writeFileSync(join(dist, "index.html"), "<script src=assets/index.js></script>");
    writeFileSync(join(dist, "assets/index.js"), "const a = 'agent-hub.newLook';");
    expect(progressEntryFiles(dist)).toEqual([]);
    for (const mark of PROGRESS_ENTRY_MARKS) {
      writeFileSync(join(dist, "assets/next.js"), `const a = ${JSON.stringify(mark)};`);
      expect(progressEntryFiles(dist)).toEqual([join("assets", "next.js")]);
    }
  } finally {
    rmSync(dist, { recursive: true, force: true });
  }
});
