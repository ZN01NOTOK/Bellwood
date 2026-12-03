import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { removeTreeWithRetry } from "../../src/daemon/platform/index.ts";
import { buildReadonlyPolicy, type SessionCapabilities } from "../../src/shared/index.ts";
import { buildAgyWorkspaceHooks, writeAgyReadonlyMcpPlan } from "../../src/vendors/agy/acp-config.ts";
import { FORK_DENY_ALL_HOOK } from "../../src/vendors/claude/settings.ts";

const cleanupDirs: string[] = [];

afterEach(async () => {
  while (cleanupDirs.length > 0) {
    await removeTreeWithRetry(cleanupDirs.pop()!);
  }
});

type WinHookShell = "cmd-shell" | "cmd-verbatim" | "pwsh";

function runInWinShell(
  shell: WinHookShell,
  command: string,
  stdin = "",
): { status: number | null; stdout: string; stderr: string } {
  const res =
    shell === "cmd-shell"
      ? spawnSync(command, {
          shell: process.env.ComSpec || "cmd.exe",
          input: stdin,
          encoding: "utf8",
          windowsHide: true,
        })
      : shell === "cmd-verbatim"
        ? spawnSync("cmd.exe", ["/d", "/c", command], {
            input: stdin,
            encoding: "utf8",
            windowsHide: true,
            windowsVerbatimArguments: true,
          })
        : spawnSync("pwsh.exe", ["-NoProfile", "-NonInteractive", "-Command", `${command}; exit $LASTEXITCODE`], {
            input: stdin,
            encoding: "utf8",
            windowsHide: true,
          });
  return { status: res.status, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
}

describe.runIf(process.platform === "win32")("Windows real cmd.exe and pwsh hook execution (V-05 & V-08)", () => {
  it("executes agy static .mjs hooks cleanly under both cmd.exe /c and pwsh -Command even with spaces in paths", () => {
    const root = mkdtempSync(join(tmpdir(), "fusa agy hooks "));
    cleanupDirs.push(root);
    const workspace = join(root, "launch dir", "agy-rules");
    const hooksDir = join(workspace, ".agents", "hooks");
    mkdirSync(workspace, { recursive: true });

    const caps: SessionCapabilities = {
      deny: { mcp: ["github"], skills: [], connectors: [], plugins: [], pluginOf: { skills: {}, mcp: {} } },
      allow: { mcp: ["docs"], skills: [] },
    };
    const policy = buildReadonlyPolicy({
      homeDir: root,
      stateDir: join(root, "state"),
      connectors: {
        deny: ["github/*"],
        allowUnannotatedServers: [],
        catalog: {
          docs: {
            probed: true,
            tools: {
              search: { readOnlyHint: true },
              mutate: { readOnlyHint: false },
            },
          },
        },
      },
    });
    const planPath = writeAgyReadonlyMcpPlan(workspace, policy, caps);
    const hooks = buildAgyWorkspaceHooks({
      readonly: true,
      readonlyPolicy: policy,
      readonlyPlanPath: planPath,
      hooksDir,
      capabilities: caps,
      platform: "win32",
    });

    type HookGroup = { PreToolUse: Array<{ matcher: string; hooks: Array<{ command: string }> }> };
    const scheduleCmd = (hooks["bellwood-schedule"] as HookGroup).PreToolUse[0]!.hooks[0]!.command;
    const roGroup = hooks["bellwood-readonly"] as HookGroup;
    const roWriteCmd = roGroup.PreToolUse[0]!.hooks[0]!.command;
    const roMcpCmd = roGroup.PreToolUse[1]!.hooks[0]!.command;
    const mcpDenyGroup = hooks["bellwood-mcp-deny"] as HookGroup;
    const mcpCallCmd = mcpDenyGroup.PreToolUse[1]!.hooks[0]!.command;

    for (const shell of ["cmd-shell", "cmd-verbatim", "pwsh"] as const) {
      const sched = runInWinShell(shell, scheduleCmd);
      expect(sched.status, `${shell} schedule stderr=${sched.stderr}`).toBe(0);
      expect(JSON.parse(sched.stdout)).toMatchObject({ decision: "deny" });

      const roWrite = runInWinShell(shell, roWriteCmd);
      expect(roWrite.status, `${shell} roWrite stderr=${roWrite.stderr}`).toBe(0);
      expect(JSON.parse(roWrite.stdout)).toMatchObject({ decision: "deny" });

      const deniedCall = runInWinShell(
        shell,
        mcpCallCmd,
        JSON.stringify({ toolCall: { name: "call_mcp_tool", args: { ServerName: "github", ToolName: "list" } } }),
      );
      expect(deniedCall.status, `${shell} mcpCall deny stderr=${deniedCall.stderr}`).toBe(0);
      expect(JSON.parse(deniedCall.stdout)).toMatchObject({ decision: "deny" });

      const allowedCall = runInWinShell(
        shell,
        mcpCallCmd,
        JSON.stringify({ toolCall: { name: "call_mcp_tool", args: { ServerName: "docs", ToolName: "search" } } }),
      );
      expect(allowedCall.status, `${shell} mcpCall allow stderr=${allowedCall.stderr}`).toBe(0);
      expect(allowedCall.stdout.trim()).toBe("");

      const roAllowed = runInWinShell(
        shell,
        roMcpCmd,
        JSON.stringify({ toolCall: { name: "call_mcp_tool", args: { ServerName: "docs", ToolName: "search" } } }),
      );
      expect(roAllowed.status, `${shell} roMcp allow stderr=${roAllowed.stderr}`).toBe(0);
      expect(roAllowed.stdout.trim()).toBe("");

      const roDenied = runInWinShell(
        shell,
        roMcpCmd,
        JSON.stringify({ toolCall: { name: "call_mcp_tool", args: { ServerName: "docs", ToolName: "mutate" } } }),
      );
      expect(roDenied.status, `${shell} roMcp deny stderr=${roDenied.stderr}`).toBe(0);
      expect(JSON.parse(roDenied.stdout)).toMatchObject({ decision: "deny" });
    }
  });

  it("executes Claude FORK_DENY_ALL_HOOK with exit code 2 and Chinese stderr under both cmd.exe /c and pwsh -Command", () => {
    const cmd = FORK_DENY_ALL_HOOK.hooks[0]!.command;
    for (const shell of ["cmd-shell", "cmd-verbatim", "pwsh"] as const) {
      const res = runInWinShell(shell, cmd);
      expect(res.status, `${shell} fork hook stdout=${res.stdout} stderr=${res.stderr}`).toBe(2);
      expect(res.stderr).toContain("不能调用任何工具");
    }
  });
});
