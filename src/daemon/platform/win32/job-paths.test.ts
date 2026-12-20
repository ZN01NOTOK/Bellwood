import { statSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { observeWindowsJob } from "./process-tree.ts";

vi.mock("node:fs", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:fs")>(),
  statSync: vi.fn(() => { throw new Error("target inspection"); }),
}));

it("requires a drive-rooted executable and explicit cwd before inspecting the target", () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const ticket = { launchId: "test", register: vi.fn(), go: vi.fn() };
  const run = (command: string, cwd?: string) => () => observeWindowsJob(ticket, {
    mode: "direct", command, cwd: cwd!, args: [], env: {},
  });
  const program = "C:\\工具 列表\\run.EXE";
  const cwd = "d:/工作 区";
  Object.defineProperty(process, "platform", { ...platform, value: "win32" });
  try {
    expect(run(program, cwd)).toThrow("target inspection");
    expect(run("e:/tools/run.exe", "C:\\")).toThrow("target inspection");
    expect(statSync).toHaveBeenCalledTimes(2);
    vi.mocked(statSync).mockClear();
    const refused = "Unsupported Windows Job target";
    for (const path of [
      "run.exe", "C:run.exe", "\\run.exe", "/run.exe", "\\\\server\\share\\run.exe",
      "//server/share/run.exe", "\\\\?\\C:\\run.exe", "//?/C:/run.exe",
      "\\\\?\\UNC\\server\\share\\run.exe", "\\\\.\\C:\\run.exe", "//./C:/run.exe",
      "1:\\run.exe", "C:\\run:stream.exe", "C:\\NUL.exe", "c:/COM¹.exe", "C:/bad\0name.exe",
    ]) {
      expect(run(path, cwd), "program " + path).toThrow(refused);
      expect(run(program, path), "cwd " + path).toThrow(refused);
    }
    expect(run(program)).toThrow(refused);
    expect(run(program, "")).toThrow(refused);
    expect(run("C:/tools/run.cmd", cwd)).toThrow(refused);
    expect(statSync).not.toHaveBeenCalled();
  } finally {
    Object.defineProperty(process, "platform", platform);
  }
});
