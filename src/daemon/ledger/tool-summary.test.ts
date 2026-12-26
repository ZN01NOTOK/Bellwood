import { describe, expect, it } from "vitest";
import { REDACTED, redactSecrets } from "./redact.ts";
import { storedStepSummary } from "./steps.ts";
import { stepOfTool, summarizeToolCall } from "./tool-summary.ts";

describe("stepOfTool：tool_use 变成“在做什么”", () => {
  it("名字照抄；Skill 带 skill 名，读写文件带 file_path，笔记本带 notebook_path", () => {
    expect(stepOfTool("Skill", { skill: "frontend-rules" })).toEqual({ type: "tool_use", name: "Skill", input: { skill: "frontend-rules" } });
    expect(stepOfTool("Read", { file_path: "/a/b/c.ts", offset: 3 })).toEqual({ type: "tool_use", name: "Read", input: { file_path: "/a/b/c.ts" } });
    expect(stepOfTool("NotebookEdit", { notebook_path: "/n.ipynb", new_source: "x" })).toEqual({
      type: "tool_use",
      name: "NotebookEdit",
      input: { notebook_path: "/n.ipynb" },
    });
  });

  it("其他参数（命令、网址、提示词）不带，免得把长内容推给网页", () => {
    expect(stepOfTool("Bash", { command: "rm -rf /" })).toEqual({ type: "tool_use", name: "Bash", input: {} });
    expect(stepOfTool("mcp__slack__search", { query: "secret" })).toEqual({ type: "tool_use", name: "mcp__slack__search", input: {} });
  });

  it("脏 input（null、字符串、数组、字段类型不对、空串）：只剩名字", () => {
    for (const input of [null, undefined, "x", 3, ["file_path"], { file_path: 5 }, { skill: "" }, { file_path: "  " }]) {
      expect(stepOfTool("Read", input)).toEqual({ type: "tool_use", name: "Read", input: {} });
    }
  });

  it("连接器调用：只留服务名、动作名（codex server / tool、agy ServerName / ToolName），参数正文不推", () => {
    expect(stepOfTool("call_mcp_tool", { ServerName: "linear", ToolName: "list_issues", Arguments: { query: "secret" } })).toEqual({
      type: "tool_use",
      name: "call_mcp_tool",
      input: { ServerName: "linear", ToolName: "list_issues" },
    });
    expect(stepOfTool("mcpToolCall", { server: "github", tool: "get_issue", arguments: { body: "x" } })).toEqual({
      type: "tool_use",
      name: "mcpToolCall",
      input: { server: "github", tool: "get_issue" },
    });
  });

  it("太长的参数截断", () => {
    const step = stepOfTool("Read", { file_path: `/${"a".repeat(1000)}` });
    expect(step.type === "tool_use" && step.input.file_path).toHaveLength(300);
  });
});

describe("trigger check history", () => {
  it.each([
    ["Bash", "command", "echo note | hub trigger add --event report --check 'echo MARKER' --stdin"],
    ["commandExecution", "command", `/bin/sh -lc 'hub trigger edit 2 --check="echo MARKER" --event report'`],
    ["powershell", "command", "& 'C:\\Program Files\\hub.exe' 'trigger' 'edit' 1 `\r\n '--check' 'echo MARKER' --event report"],
    ["run_command", "CommandLine", "cmd /c HUB.EXE trigger add ^\r\n --event report --check=\"echo MARKER\""],
    ["bash", "command", "hub --check 'echo MARKER' trigger test --event report"],
    ["bash", "command", "git diff --check && hub trigger 2>log test --event report --check=x"],
    ["bash", "command", "hub trigger <note add --check MARKER --stdin"],
    ["bash", "command", "hub trigger >out test --ev\\\nent report --ch\\\neck=MARKER"],
    ["powershell", "command", "& hub @('trigger', 'edit', '1', '--check', 'MARKER', '--event', 'report')"],
    ["run_command", "CommandLine", "cmd /c hub.exe trigger <note add --event report --check=MARKER --stdin"],
    ["bash", "command", `tool --check=MARKER ${" ".repeat(500)}--event=report`],
    ["shell", "description", "hub tri\\\ngger edit 3 --event report --ch'ec'k 'echo MARKER'"],
    ["bash", "command", `cmd='echo MARKER'; ${" ".repeat(300)}hub trigger add --event report --check "$cmd"`],
  ])("omits the entire argument before truncation for %s %s", (name, key, value) => {
    expect(summarizeToolCall(name, { [key]: value })).toBe(name);
    expect(redactSecrets(value)).toBe(REDACTED);
    expect(storedStepSummary(value)).toBe(REDACTED);
  });

  it.each([
    "git diff --check",
    "hub trigger add --help",
    "hub trigger test --event report",
    "Please check the trigger after review.",
    "git diff --check src/hub/trigger.test.ts",
    "hub trigger list && git diff --check",
    "hub trigger add --event report --name ordinary --stdin",
    "hub trigger edit 1 --on 'run --check-only'",
    "other trigger add --check test",
  ])("preserves %s", command => {
    expect(summarizeToolCall("Bash", { command })).toBe(`Bash: ${command}`);
    expect(redactSecrets(command)).toBe(command);
    expect(storedStepSummary(command)).toBe(command);
  });
});
