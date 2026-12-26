import { describe, expect, it } from "vitest";
import type { MemoryFinding } from "../../../shared/index.ts";
import { makePersonaView, makeTrigger } from "../../test-utils.ts";
import { homeRows, type HomeRowsInput } from "./rows.ts";

const input = (over: Partial<HomeRowsInput> = {}): HomeRowsInput => ({
  persona: makePersonaView({ memoryFileCount: 3, envKeyCount: 2, workerRoleCount: 3 }),
  folders: [{ path: "/home/me/pay-gateway/" }],
  triggers: [makeTrigger(), makeTrigger({ id: 2 }), makeTrigger({ id: 3, status: "completed" })],
  changedCapabilities: 0,
  archived: false,
  project: { setupCommand: null },
  ...over,
});
const shown = (over?: Partial<HomeRowsInput>) => homeRows(input(over)).map(({ label, value }) => `${label}: ${value}`);
const valueOf = (label: string, over?: Partial<HomeRowsInput>) => homeRows(input(over)).find((row) => row.label === label)?.value;

describe("Profile home rows", () => {
  it("follow the order of the original, then Worktree setup and History", () => {
    expect(shown()).toEqual([
      "Folder: pay-gateway", "Triggers: 2", "Capabilities: Default", "Memory: 4 files", "Worker roles: 3", "Environment: 2", "Worktree setup: None", "History: None",
    ]);
  });

  it("leave out Worker roles and Worktree setup without a project, and Capabilities once archived", () => {
    expect(homeRows(input({ project: null })).map(({ page }) => page)).toEqual(["folders", "triggers", "capabilities", "memory", "environment", "history"]);
    expect(homeRows(input({ archived: true })).map(({ page }) => page)).not.toContain("capabilities");
  });

  it("name the only folder, and count several", () => {
    expect(valueOf("Folder", { folders: [{ path: "C:\\work\\api" }] })).toBe("api");
    expect(valueOf("Folders", { folders: [{ path: "/a" }, { path: "/b" }] })).toBe("2");
    expect(valueOf("Folders", { folders: [] })).toBe("None");
  });

  it("say how many capabilities the project changed, and nothing while that is not known", () => {
    expect(valueOf("Capabilities", { changedCapabilities: 3 })).toBe("3 changed");
    expect(valueOf("Capabilities", { changedCapabilities: null })).toBeNull();
  });

  const loose = { kind: "loose_text" } as MemoryFinding;
  it.each([
    [{ text: "a", memoryFileCount: 0 }, "1 file"],
    [{ text: " ", memoryFileCount: 1 }, "1 file"],
    [{ text: "", memoryFileCount: 0 }, "Empty"],
    [{ text: "a", memoryFileCount: null }, null],
    [{ text: "a", memoryFileCount: 3, findings: [loose] }, "1 issue"],
    [{ text: "a", memoryFileCount: 3, findings: [loose, loose] }, "2 issues"],
    [{ text: "a", memoryFileCount: 3, findings: [{ kind: "from_a_newer_version" } as unknown as MemoryFinding] }, "4 files"],
  ])("show Memory %j as %s", (persona, value) => {
    expect(valueOf("Memory", { persona: makePersonaView(persona) })).toBe(value);
  });

  it("show Worktree setup as Configured only with a command in it", () => {
    expect(valueOf("Worktree setup", { project: { setupCommand: "pnpm install" } })).toBe("Configured");
    expect(valueOf("Worktree setup", { project: { setupCommand: "  " } })).toBe("None");
  });
});
