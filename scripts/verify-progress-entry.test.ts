import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { progressEntryFiles } from "./verify-progress-entry.ts";

it("rejects retired desktop switches in built assets", () => {
  const dist = mkdtempSync(join(tmpdir(), "bellwood-progress-entry-"));
  try {
    mkdirSync(join(dist, "assets"));
    writeFileSync(join(dist, "index.html"), "<script src=assets/index.js></script>");
    writeFileSync(join(dist, "assets/index.js"), "const a = 'agent-hub.newLook';");
    expect(progressEntryFiles(dist)).toEqual([]);
    for (const mark of ["desktop-progress", "agent-hub.desktopProgress.v1", "Back to current desktop"]) {
      writeFileSync(join(dist, "assets/next.js"), `const a = ${JSON.stringify(mark)};`);
      expect(progressEntryFiles(dist)).toEqual([join("assets", "next.js")]);
    }
  } finally {
    rmSync(dist, { recursive: true, force: true });
  }
});
