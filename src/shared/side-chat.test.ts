import { describe, expect, it } from "vitest";
import {
  AGENT_VENDORS,
  HUB_COMMANDS,
  MAX_WORKER_TITLE_CHARS,
  SIDE_CHAT_DEFAULT_TITLE,
  SIDE_CHAT_HUB_COMMANDS,
  SIDE_CHAT_RETURN_MAX_CHARS,
  WORKER_KINDS,
  deriveSideChatTitleFromMessage,
  formatSideChatReturnText,
  hubCommandAllowed,
  isSideChatReturnEvent,
  validateSideChatReturnSummary,
  workerKindOf,
  workerWriteScope,
  type HubCommand,
  type WorkerMessageMeta,
  type WorkerRecord,
} from "./index.ts";

describe("side chat unchanged regression rules", () => {
  it("defaults legacy Worker records without kind to task and preserves side_chat", () => {
    expect(WORKER_KINDS).toEqual(["task", "side_chat"]);
    const legacy = { id: 1 } as Pick<WorkerRecord, "kind">;
    expect(workerKindOf(legacy)).toBe("task");
    expect(workerKindOf({ kind: "task" })).toBe("task");
    expect(workerKindOf({ kind: "side_chat" })).toBe("side_chat");
    expect(workerKindOf({ workerKind: "side_chat" })).toBe("side_chat");
    expect(workerKindOf(null)).toBe("task");
  });

  it("distinguishes side_chat_returned from standard Worker events", () => {
    const report: Pick<WorkerMessageMeta, "event"> = { event: "report" };
    const returned: Pick<WorkerMessageMeta, "event"> = { event: "side_chat_returned" };
    expect(isSideChatReturnEvent(report)).toBe(false);
    expect(isSideChatReturnEvent(returned)).toBe(true);
    expect(isSideChatReturnEvent(null)).toBe(false);
  });

  it("keeps task Worker hub permissions limited to status, checklist and scoped history", () => {
    expect(hubCommandAllowed("worker", "history")).toBe(true);
    expect(hubCommandAllowed("worker", "history", "side_chat")).toBe(false);
    expect(hubCommandAllowed("worker", "status")).toBe(true);
    expect(hubCommandAllowed("worker", "checklist")).toBe(true);
    expect(hubCommandAllowed("worker", "graph.show")).toBe(false);
    expect(hubCommandAllowed("worker", "worker.start")).toBe(false);
    expect(hubCommandAllowed("worker", "memory.set")).toBe(false);
  });

  it("keeps role=worker write scope bounded outside dataDir across platforms", () => {
    const scope = workerWriteScope({
      role: "worker",
      dataDir: "/home/dev/.agent-hub",
      cwd: "/home/dev/repo",
    });
    expect(scope).not.toBeNull();
    expect(scope!.writableDirs).toEqual([]);
    expect(scope!.readScope.connectable).toEqual(["/home/dev/.agent-hub/run/hub.sock"]);
  });
});

describe("side chat new behavior acceptance contracts", () => {
  it("allows every read-only hub command for side_chat and forbids every mutating hub command (S11)", () => {
    const allowSet = new Set<HubCommand>(SIDE_CHAT_HUB_COMMANDS);
    expect(allowSet.has("graph.show")).toBe(true);
    expect(allowSet.has("worker.list")).toBe(true);
    expect(allowSet.has("memory.show")).toBe(true);
    expect(allowSet.has("role.list")).toBe(true);
    expect(allowSet.has("role.show")).toBe(true);

    for (const cmd of HUB_COMMANDS) {
      expect(hubCommandAllowed("worker", cmd, "side_chat"), `command ${cmd}`).toBe(allowSet.has(cmd));
    }

    const forbiddenWrites: HubCommand[] = [
      "worker.start",
      "worker.send",
      "worker.end",
      "worker.max-time",
      "graph.create",
      "graph.patch",
      "graph.done",
      "graph.decide",
      "graph.skip",
      "graph.cancel",
      "graph.finish",
      "ask",
      "ask.close",
      "memory.set",
      "role.set",
      "role.remove",
      "project.create",
      "project.attach",
      "project.detach",
      "project.setup",
      "trigger.add",
      "trigger.edit",
      "trigger.pause",
      "trigger.resume",
      "trigger.remove",
      "router.report",
    ];
    for (const cmd of forbiddenWrites) {
      expect(hubCommandAllowed("worker", cmd, "side_chat"), `write command ${cmd}`).toBe(false);
    }
  });

  it("validates return summaries for emptiness and max length bounds (S3, S9)", () => {
    expect(validateSideChatReturnSummary("   \n\t  ")).toMatchObject({ ok: false });
    expect(validateSideChatReturnSummary("  决定采用方案 A，先落 SQLite 迁移。  ")).toEqual({
      ok: true,
      text: "决定采用方案 A，先落 SQLite 迁移。",
    });
    expect(validateSideChatReturnSummary("a".repeat(SIDE_CHAT_RETURN_MAX_CHARS + 1))).toMatchObject({ ok: false });
  });

  it("derives single-line titles from the first side-chat user message (S1)", () => {
    expect(deriveSideChatTitleFromMessage("   \n  ")).toBe(SIDE_CHAT_DEFAULT_TITLE);
    expect(deriveSideChatTitleFromMessage("讨论缓存策略\n第二行细节")).toBe("讨论缓存策略");
    const longLine = "长标题".repeat(60);
    const derived = deriveSideChatTitleFromMessage(longLine);
    expect([...derived].length).toBeLessThanOrEqual(MAX_WORKER_TITLE_CHARS);
    expect(derived.includes("\n")).toBe(false);
  });

  it("formats a project-agnostic return envelope referencing existing read-only hub inspection (S3, S10)", () => {
    expect(AGENT_VENDORS.length).toBe(8);
    const formatted = formatSideChatReturnText({
      workerId: 42,
      title: "缓存策略讨论",
      summary: "采用单写入者模式，并在右侧面板显式回流。",
    });
    expect(formatted).toContain("#42");
    expect(formatted).toContain("缓存策略讨论");
    expect(formatted).toContain("采用单写入者模式，并在右侧面板显式回流。");
    expect(formatted).not.toContain("origin/main");
    expect(formatted).not.toContain("pnpm");
  });
});
