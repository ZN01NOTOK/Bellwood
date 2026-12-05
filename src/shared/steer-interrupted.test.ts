import { describe, expect, it } from "vitest";
import {
  STEER_INTERRUPTED_TOOLS_MAX,
  STEER_INTERRUPTED_TOOL_DESC_MAX_CHARS,
  STEER_INTERRUPT_NOTE,
  SYSTEM_EVENTS,
  formatSteerInterruptedNotice,
  steerInterruptNote,
  systemMessageDedupeKey,
  systemNoticeText,
  type SystemMessageMeta,
} from "./index.ts";

describe("steer interrupted shared contract", () => {
  it("exports bounded limits for interrupted tools", () => {
    expect(STEER_INTERRUPTED_TOOLS_MAX).toBe(5);
    expect(STEER_INTERRUPTED_TOOL_DESC_MAX_CHARS).toBe(80);
  });

  it("returns STEER_INTERRUPT_NOTE verbatim when no tools were interrupted", () => {
    expect(steerInterruptNote()).toBe(STEER_INTERRUPT_NOTE);
    expect(steerInterruptNote([])).toBe(STEER_INTERRUPT_NOTE);
    expect(steerInterruptNote(["   ", ""])).toBe(STEER_INTERRUPT_NOTE);
  });

  it("formats Chinese steerInterruptNote with semicolon-separated tools, cap, truncation, and no middle dot", () => {
    const single = steerInterruptNote(["aws login"]);
    expect(single).toContain("你上一轮被下面这条新消息打断了");
    expect(single).toContain("aws login");
    expect(single).toContain("重新启动");
    expect(single).not.toContain("·");

    const many = steerInterruptNote(["cmd1", "cmd2", "cmd3", "cmd4", "cmd5", "cmd6", "cmd7"]);
    expect(many).toContain("cmd1；cmd2；cmd3；cmd4；cmd5；等共 7 个");
    expect(many).not.toContain("cmd6");
    expect(many).not.toContain("·");

    const longDesc = "a".repeat(STEER_INTERRUPTED_TOOL_DESC_MAX_CHARS + 20);
    const truncated = steerInterruptNote([longDesc]);
    expect(truncated).toContain(`${"a".repeat(STEER_INTERRUPTED_TOOL_DESC_MAX_CHARS - 1)}…`);
    expect(truncated).not.toContain(longDesc);
  });

  it("formats English web notice for single, multiple, overflow, and truncated tool descriptions", () => {
    expect(formatSteerInterruptedNotice(["aws login"])).toBe(
      "Stopped running command (aws login) after new message",
    );
    expect(formatSteerInterruptedNotice(["aws login", "pnpm test"])).toBe(
      "Stopped running commands (aws login, pnpm test) after new message",
    );
    expect(formatSteerInterruptedNotice(["c1", "c2", "c3", "c4", "c5", "c6", "c7"])).toBe(
      "Stopped running commands (c1, c2, c3, c4, c5, +2 more) after new message",
    );
    expect(formatSteerInterruptedNotice([])).toBe("Stopped running commands after new message");

    const longDesc = "x".repeat(STEER_INTERRUPTED_TOOL_DESC_MAX_CHARS + 10);
    const notice = formatSteerInterruptedNotice([longDesc]);
    expect(notice).toContain(`${"x".repeat(STEER_INTERRUPTED_TOOL_DESC_MAX_CHARS - 1)}…`);
    expect(notice).not.toContain("·");
  });

  it("registers turn.steer_interrupted in SYSTEM_EVENTS, dedupe keys, and systemNoticeText", () => {
    expect(SYSTEM_EVENTS).toContain("turn.steer_interrupted");
    const meta: SystemMessageMeta = {
      event: "turn.steer_interrupted",
      sessionId: 7,
      triggerMessageId: 42,
      tools: ["aws login"],
    };
    expect(systemMessageDedupeKey(3, meta)).toBe("system:3:turn.steer_interrupted:7:42");
    expect(
      systemNoticeText({
        sender: "system",
        meta,
        text: "fallback",
      }),
    ).toBe("Stopped running command (aws login) after new message");
  });
});
