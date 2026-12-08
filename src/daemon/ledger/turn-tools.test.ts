import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { WorkerId } from "../../shared/domain.ts";
import { TURN_TOOL_TARGET_MAX_CHARS } from "../../shared/limits.ts";
import { normalizeTurnToolTarget } from "./turn-tools.ts";
import { workerOpsFixture } from "./test-helpers.ts";

let f: ReturnType<typeof workerOpsFixture>;
let workerId: WorkerId;
beforeEach(() => {
  f = workerOpsFixture();
  workerId = f.hub("worker.start", { title: "Worker", task: "Inspect", noWorktree: true }).data.worker.id;
  f.emit(workerId, { type: "session.started", resumed: false, model: null, tools: [], at: f.now() });
});
afterEach(async () => { await f.close(); });

const toolsOf = () => f.db.all<{ tool_use_id: string; status: string; ended_at: number | null }>(
  "SELECT tt.tool_use_id, tt.status, tt.ended_at FROM turn_tools tt JOIN turns t ON t.id = tt.turn_id WHERE t.session_id = ? ORDER BY t.id, tt.tool_use_id",
  f.sessionOf(workerId),
);
const tool = (toolUseId: string, command: string) =>
  f.emit(workerId, { type: "agent.tool", uuid: `u-${toolUseId}`, toolUseId, name: "Bash", input: { command }, at: f.now() });
const result = (toolUseId: string) => f.emit(workerId, { type: "agent.tool_result", toolUseIds: [toolUseId], at: f.now() });
const show = () => f.hub("worker.show", { workerId }).text;

it("records a tool completion that arrives after live session state was refreshed", () => {
  f.begin(workerId);
  tool("cmd-1", "printf old");
  expect(show()).toContain("printf old");
  f.ledger.refreshSessionState(f.sessionOf(workerId));
  f.advance(4_000);
  result("cmd-1");
  f.emit(workerId, { type: "agent.thinking", uuid: "after-result", at: f.now() });
  expect(show()).not.toMatch(/现在：.*printf old/);
  expect(toolsOf()).toEqual([{ tool_use_id: "cmd-1", status: "done", ended_at: f.now() }]);
});

it("stops showing a tool as running once its turn ends without a result", () => {
  const brief = f.begin(workerId);
  tool("cmd-2", "sleep 100");
  f.advance(1_000);
  f.end(workerId, { messageIds: [brief] });
  expect(show()).not.toMatch(/现在：.*sleep 100/);
  expect(toolsOf()).toEqual([{ tool_use_id: "cmd-2", status: "unconfirmed", ended_at: f.now() }]);
});

it("records a late result against the ended turn that ran the tool", () => {
  const brief = f.begin(workerId);
  tool("cmd-3", "printf late");
  f.end(workerId, { messageIds: [brief] });
  f.advance(2_000);
  result("cmd-3");
  expect(toolsOf()).toEqual([{ tool_use_id: "cmd-3", status: "done", ended_at: f.now() }]);
});

it("ignores a repeated result and a result for an unknown tool", () => {
  f.begin(workerId);
  tool("cmd-4", "printf once");
  result("cmd-4");
  const first = toolsOf();
  f.advance(1_000);
  result("cmd-4");
  result("never-started");
  expect(toolsOf()).toEqual(first);
  expect(first).toEqual([{ tool_use_id: "cmd-4", status: "done", ended_at: expect.any(Number) }]);
});

it("records a tool emitted after the wall clock moves backward past the turn start", () => {
  f.begin(workerId);
  f.advance(-5);
  tool("rollback-call", "printf live");
  expect(toolsOf()).toEqual([{ tool_use_id: "rollback-call", status: "running", ended_at: null }]);
});

it("records a tool start emitted after the wall clock moves backward past the call", () => {
  f.begin(workerId);
  f.emit(workerId, { type: "agent.tool", uuid: "pending", toolUseId: "rollback-start", name: "Bash", input: {}, pending: true, at: f.now() });
  f.advance(-5);
  f.emit(workerId, { type: "agent.tool_running", toolUseId: "rollback-start", at: f.now() });
  expect(toolsOf()).toEqual([{ tool_use_id: "rollback-start", status: "running", ended_at: null }]);
});

it("completes a tool after the wall clock moves backward past the call", () => {
  f.begin(workerId);
  tool("rollback-result", "printf finished");
  f.advance(-5);
  result("rollback-result");
  expect(toolsOf()).toEqual([{ tool_use_id: "rollback-result", status: "done", ended_at: f.now() }]);
});

describe("normalizeTurnToolTarget", () => {
  it("normalizes POSIX and Windows paths inside workspace roots to POSIX relative paths", () => {
    expect(normalizeTurnToolTarget("/repo/src/shared/limits.ts", ["/repo"])).toBe("src/shared/limits.ts");
    expect(normalizeTurnToolTarget("./src/a/../b.ts", ["/repo"])).toBe("src/b.ts");
    expect(normalizeTurnToolTarget("src\\shared\\limits.ts", ["/repo"])).toBe("src/shared/limits.ts");
    expect(normalizeTurnToolTarget("C:\\Work\\App\\src\\index.ts", ["c:/work/app"])).toBe("src/index.ts");
    expect(normalizeTurnToolTarget("\\\\server\\share\\proj\\src\\a.ts", ["//SERVER/Share/proj"])).toBe("src/a.ts");
    expect(normalizeTurnToolTarget("/private/var/folders/test/repo/src/a.ts", ["/var/folders/test/repo"])).toBe("src/a.ts");
  });

  it("rejects external paths, temp dirs, traversal escapes, .git, and node_modules", () => {
    expect(normalizeTurnToolTarget("/etc/passwd", ["/repo"])).toBeNull();
    expect(normalizeTurnToolTarget("/repo-other/src/a.ts", ["/repo"])).toBeNull();
    expect(normalizeTurnToolTarget("/repo", ["/repo"])).toBeNull();
    expect(normalizeTurnToolTarget("D:\\other\\file.ts", ["C:\\Work\\App"])).toBeNull();
    expect(normalizeTurnToolTarget("../outside.ts", ["/repo"])).toBeNull();
    expect(normalizeTurnToolTarget("src/../../outside.ts", ["/repo"])).toBeNull();
    expect(normalizeTurnToolTarget("/tmp/scratch.txt", ["/repo"])).toBeNull();
    expect(normalizeTurnToolTarget(join(tmpdir(), "scratch.txt"), ["/repo"])).toBeNull();
    expect(normalizeTurnToolTarget("/tmp/file.ts", ["/tmp"])).toBeNull();
    expect(normalizeTurnToolTarget("file.ts", ["/tmp"])).toBeNull();
    expect(normalizeTurnToolTarget("/repo/.git/HEAD", ["/repo"])).toBeNull();
    expect(normalizeTurnToolTarget("sub/.git/config", ["/repo"])).toBeNull();
    expect(normalizeTurnToolTarget("/repo/node_modules/pkg/index.js", ["/repo"])).toBeNull();
    expect(normalizeTurnToolTarget("packages/web/node_modules/x/y.js", ["/repo"])).toBeNull();
  });

  it("truncates long relative targets to TURN_TOOL_TARGET_MAX_CHARS", () => {
    const longPath = `src/${"a".repeat(300)}.ts`;
    const normalized = normalizeTurnToolTarget(`/repo/${longPath}`, ["/repo"]);
    expect(normalized).not.toBeNull();
    expect([...normalized!].length).toBe(TURN_TOOL_TARGET_MAX_CHARS);
    expect(normalized!.endsWith("…")).toBe(true);
  });
});

it("records normalized turn_tools.target for read/edit tools across vendor input keys and skips non-file tools", () => {
  const cwd = f.db.get<{ cwd: string }>("SELECT cwd FROM agent_sessions WHERE id = ?", f.sessionOf(workerId))!.cwd;
  f.begin(workerId);
  f.emit(workerId, { type: "agent.tool", uuid: "r1", toolUseId: "r1", name: "Read", input: { file_path: join(cwd, "src", "a.ts") }, at: f.now() });
  f.emit(workerId, { type: "agent.tool", uuid: "r2", toolUseId: "r2", name: "read_file", input: { Path: join(cwd, "src", "b.ts") }, at: f.now() });
  f.emit(workerId, { type: "agent.tool", uuid: "r3", toolUseId: "r3", name: "view_file", input: { AbsolutePath: join(cwd, "src", "c.ts") }, at: f.now() });
  f.emit(workerId, { type: "agent.tool", uuid: "e1", toolUseId: "e1", name: "Edit", input: { TargetFile: "src\\d.ts" }, at: f.now() });
  f.emit(workerId, { type: "agent.tool", uuid: "e2", toolUseId: "e2", name: "Write", input: { notebook_path: join(cwd, "nb", "e.ipynb") }, at: f.now() });
  f.emit(workerId, { type: "agent.tool", uuid: "r4", toolUseId: "r4", name: "Read", input: { path: join(cwd, "node_modules", "pkg", "index.js") }, at: f.now() });
  f.emit(workerId, { type: "agent.tool", uuid: "r5", toolUseId: "r5", name: "Read", input: { file_path: "/etc/hosts" }, at: f.now() });
  f.emit(workerId, { type: "agent.tool", uuid: "c1", toolUseId: "c1", name: "Bash", input: { command: "echo hi" }, at: f.now() });

  const targets = f.db.all<{ tool_use_id: string; target: string | null }>(
    "SELECT tt.tool_use_id, tt.target FROM turn_tools tt JOIN turns t ON t.id = tt.turn_id WHERE t.session_id = ? ORDER BY tt.rowid",
    f.sessionOf(workerId),
  );
  expect(targets).toEqual([
    { tool_use_id: "r1", target: "src/a.ts" },
    { tool_use_id: "r2", target: "src/b.ts" },
    { tool_use_id: "r3", target: "src/c.ts" },
    { tool_use_id: "e1", target: "src/d.ts" },
    { tool_use_id: "e2", target: "nb/e.ipynb" },
    { tool_use_id: "r4", target: null },
    { tool_use_id: "r5", target: null },
    { tool_use_id: "c1", target: null },
  ]);
});

it("falls back to project mainFolder when a worktree session reads a file under mainFolder", () => {
  const sid = f.sessionOf(workerId);
  const mainFolder = f.db.get<{ path: string }>("SELECT path FROM project_folders WHERE is_main = 1 LIMIT 1")!.path;
  const fakeWorktree = join(mainFolder, "..", "wt-isolated");
  f.db.run("UPDATE agent_sessions SET cwd = ? WHERE id = ?", fakeWorktree, sid);
  f.begin(workerId);
  f.emit(workerId, { type: "agent.tool", uuid: "mf1", toolUseId: "mf1", name: "Read", input: { file_path: join(mainFolder, "src", "main-only.ts") }, at: f.now() });
  expect(
    f.db.get<{ target: string | null }>("SELECT target FROM turn_tools WHERE tool_use_id = 'mf1'")?.target,
  ).toBe("src/main-only.ts");
});
