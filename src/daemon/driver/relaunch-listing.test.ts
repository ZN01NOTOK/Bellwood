// 热替换时重取记忆文件清单只有 claude 驱动做（prompt-snapshot.test.ts）；其他厂商的启动输入和缓存前缀不能跟着变。
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import type { DriverOptions, LaunchFiles } from "../../shared/index.ts";
import { makeCodexStopHarness, makeOtherAcpVendorHarness, makePiStopHarness, makeSessionRow, type OtherAcpVendor } from "./fake-stop-vendors-fixture.ts";

type PrepareLaunch = DriverOptions["prepareLaunch"];
const acp = (vendor: OtherAcpVendor) => (prepareLaunch: PrepareLaunch) => makeOtherAcpVendorHarness(vendor, { prepareLaunch });
const HARNESSES = {
  codex: (prepareLaunch: PrepareLaunch) => makeCodexStopHarness({ prepareLaunch }),
  pi: (prepareLaunch: PrepareLaunch) => makePiStopHarness({ prepareLaunch }),
  cursor: acp("cursor"),
  deepseek: acp("deepseek"),
  kimi: acp("kimi"),
  opencode: acp("opencode"),
};

let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
});

it.each(Object.keys(HARNESSES) as Array<keyof typeof HARNESSES>)("%s：热替换沿用比较时准备的那份启动文件，清单不重取", async (vendor) => {
  let listing = "a.md";
  let fingerprint = "v1";
  const previousListings: Array<LaunchFiles["memoryListing"]> = [];
  const h = HARNESSES[vendor](async (_row, previous): Promise<LaunchFiles> => {
    previousListings.push(previous);
    const memoryListing = previous ?? { dir: "/memory", text: listing };
    const promptFile = join(h.dir, "prompt.md");
    writeFileSync(promptFile, memoryListing.text);
    return { promptFile, memoryListing, env: vendor === "pi" ? { PI_CODING_AGENT_DIR: join(h.dir, ".pi", "agent") } : {}, fingerprint };
  });
  cleanup = h.cleanup;
  h.store.add(makeSessionRow(1, vendor, h.cwd));
  await h.driver.send(1, { messageIds: [1], source: "user", text: "一" });
  await h.waitFor("turn.ended");
  listing = "a.md b.md";
  fingerprint = "v2";
  await h.driver.send(1, { messageIds: [2], source: "user", text: "二" });
  await h.waitFor("session.started", undefined, 2);
  expect(previousListings).toEqual([undefined, { dir: "/memory", text: "a.md" }]);
  expect(readFileSync(join(h.dir, "prompt.md"), "utf8")).toBe("a.md");
});
