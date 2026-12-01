import { agentSeatOf, launchVendorOf } from "../shared/agent-seat.ts";
import type { LaunchContext, ProjectCard, WorkerRecord } from "../shared/index.ts";
import { buildFingerprintPrompt, buildSystemPrompt, type SystemPromptEnv } from "./prompt.ts";

export const TEST_MEMORY_DIR = "/data/state/pm-memory/1";

/** The system prompt the launch preparer would write for this context, with a fixed memory directory. */
export function systemPromptOf(ctx: LaunchContext, cwd: string, launchDir?: string): string {
  return buildSystemPrompt(agentSeatOf(ctx, TEST_MEMORY_DIR), launchVendorOf(ctx), envOf(cwd, launchDir));
}

export function fingerprintPromptOf(ctx: LaunchContext, cwd: string, launchDir?: string): string {
  return buildFingerprintPrompt(agentSeatOf(ctx, TEST_MEMORY_DIR), launchVendorOf(ctx), envOf(cwd, launchDir));
}

function envOf(cwd: string, launchDir: string | undefined): SystemPromptEnv {
  return launchDir === undefined ? { cwd } : { cwd, launchDir };
}

export const card = (id: number, name: string, mainFolder: string, otherFolders: string[] = [], description: string | null = null): ProjectCard => ({
  id,
  name,
  description,
  mainFolder,
  otherFolders,
});

export function projectContext(over: Partial<LaunchContext> = {}): LaunchContext {
  return {
    sessionId: 7,
    role: "pm",
    conversationId: 3,
    pm: { id: 1, name: "小林", vendor: "claude", persona: "# 性格设定\n\n- 说话直接。\n", personaRevision: 2 },
    project: card(1, "foo", "/work/foo", ["/work/foo-docs"], "做一个记账小工具"),
    worker: null,
    ...over,
  };
}

export function noProjectContext(over: Partial<LaunchContext> = {}): LaunchContext {
  return {
    sessionId: 8,
    role: "pm",
    conversationId: 2,
    pm: { id: 2, name: "阿周", vendor: "claude", persona: "" },
    project: null,
    worker: null,
    ...over,
  };
}

function workerRecord(over: Partial<WorkerRecord> = {}): WorkerRecord {
  return {
    id: 5,
    projectId: 1,
    pmId: 1,
    pmConversationId: 3,
    workerConversationId: 11,
    title: "修登录按钮",
    task: "登录按钮点了没反应，查原因并修好。验收：pnpm test 全绿。",
    model: null,
    effort: null,
    readonly: false,
    workspace: "worktree",
    branch: "hub/5-修登录按钮",
    worktreePath: "/data/worktrees/1/5",
    baseCommit: "abc1234",
    status: "open",
    createdAt: 0,
    updatedAt: 0,
    ...over,
  };
}

export function workerContext(over: Partial<WorkerRecord> = {}): LaunchContext {
  return {
    sessionId: 9,
    role: "worker",
    conversationId: 11,
    pm: { id: 1, name: "小林", persona: "# 性格设定\n\n- 说话直接。\n" },
    project: card(1, "foo", "/work/foo", ["/work/foo-docs"], "做一个记账小工具"),
    worker: workerRecord(over),
  };
}
