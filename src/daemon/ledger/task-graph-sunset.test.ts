import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { askOf } from "../../shared/domain.ts";
import { GRAPH_AUTHORING_RETIRED, HUB_EXIT, hubPath, type RetiredHubCommand } from "../../shared/hub.ts";
import { MAX_GRAPH_SPEC_BYTES } from "../../shared/limits.ts";
import { ROUTER_DISPATCH_AGENT_PATH } from "../../shared/router.ts";
import { GRAPH_SUNSET_NOTICE } from "../../shared/pm-agenda.ts";
import { INDEPENDENT_SLOT_RETIRED } from "../../shared/worker-protection.ts";
import { createAgentApi } from "../agent-api/server.ts";
import { createSessionTokens } from "../agent-api/tokens.ts";
import { reportBlock } from "./pm-friction-fixture.ts";
import { insertSeedGraph } from "./task-graph-fixture.ts";
import { workerOpsFixture } from "./test-helpers.ts";

let f: ReturnType<typeof workerOpsFixture>;
beforeEach(() => { f = workerOpsFixture(); });
afterEach(() => f.close());

const step = { key: "new", title: "New", brief: "Do it", vendor: "codex" };
const spec = (value: object) => JSON.stringify(value);
const authoring: [string, RetiredHubCommand, object][] = [
  ["create with steps", "graph.create", { title: "New", specJson: spec({ goal: "Ship", steps: [step] }) }],
  ["create with nodes", "graph.create", { specJson: spec({ title: "New", nodes: [step], edges: [] }) }],
  ["create a step that needs approval", "graph.create", { specJson: spec({ title: "New", steps: [{ ...step, noOuterSandbox: true, slot: "lab", review: true }] }) }],
  ["create with an unreadable spec", "graph.create", { specJson: "{" }],
  ["patch adding a step", "graph.patch", { graphId: 1, specJson: spec({ addSteps: [step] }) }],
  ["patch through the older names", "graph.patch", { graphId: 1, specJson: spec({ addNodes: [step], updateNodes: [{ key: "later", title: "X" }], removeNodes: ["run"], skipNodes: ["plan"] }) }],
  ["patch that only settles steps", "graph.patch", { graphId: 1, specJson: spec({ doneSteps: ["plan"], skipSteps: ["later"] }) }],
  ["patch mixing edits with settling", "graph.patch", { graphId: 1, specJson: spec({ goal: "Other", updateSteps: [{ key: "later", brief: "X" }], removeSteps: ["run"], skipSteps: ["plan"] }) }],
  ["patch without a graph number", "graph.patch", { specJson: spec({ title: "Renamed" }) }],
];

const oldGraph = () => insertSeedGraph(f.db, f.pm.sessionId, { title: "Old", goal: "Finish", steps: [
  { key: "plan", title: "Plan" }, { key: "run", title: "Run", brief: "Run it", vendor: "claude" }, { key: "later", title: "Later" },
] });

const stored = () => f.db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> 'hub_calls'")
  .map(({ name }) => [name, f.db.all(`SELECT * FROM "${name}"`)]);

/** The agent API with every preparation step counted. */
function countedApi() {
  const prepare = {
    probeWorkspace: vi.fn(async () => ({ kind: "ok" as const, isRepoWithCommit: false, hasUncommittedChanges: false })),
    refreshVendor: vi.fn(async () => undefined),
    probePr: vi.fn(async () => null),
    probePrByUrl: vi.fn(async () => null),
    capabilityInventory: { get: vi.fn(async () => ({ scannedAt: 1, items: [], groups: [], truncated: false })) },
  };
  const reconcile = vi.spyOn(f.ledger, "reconcileHubBranches");
  const tokens = createSessionTokens();
  const app = createAgentApi({ ledger: f.ledger, tokens, ...prepare, boundSocketPath: () => join(f.root, "unused.sock") });
  const calls = [prepare.probeWorkspace, prepare.refreshVendor, prepare.probePr, prepare.probePrByUrl, prepare.capabilityInventory.get, reconcile];
  return {
    app, tokens,
    prepared: () => calls.reduce((sum, call) => sum + call.mock.calls.length, 0),
    post: (path: string, payload: object, token = tokens.issue(f.pm.sessionId)) =>
      app.inject({ method: "POST", url: path, payload, headers: { authorization: `Bearer ${token}` } }),
  };
}

describe("creating and changing task graphs is refused", () => {
  it.each(authoring)("%s: refused over the API and in the ledger, with nothing prepared or stored", async (_name, command, args) => {
    const graphId = oldGraph();
    const api = countedApi();
    try {
      const before = stored();
      const reply = await api.post(hubPath(command), args);
      expect(reply.statusCode).toBe(409);
      expect(reply.json()).toEqual({ ok: false, code: "conflict", message: GRAPH_AUTHORING_RETIRED });
      expect(() => f.hub(command, args as never)).toThrow(GRAPH_AUTHORING_RETIRED);
      expect(stored()).toEqual(before);
      expect(api.prepared()).toBe(0);

      // The same counters do see an ordinary command on the same graph.
      expect((await api.post(hubPath("graph.skip"), { graphId, nodeKey: "plan" })).statusCode).toBe(200);
      expect(api.prepared()).toBeGreaterThan(0);
    } finally {
      await api.app.close();
    }
  });

  it("checks the token, the role and the parameters before it answers that authoring is closed", async () => {
    oldGraph();
    const worker = f.hub("worker.start", { title: "Job", task: "Run", noWorktree: true }).data.worker;
    const api = countedApi();
    try {
      const workerToken = api.tokens.issue(f.sessionOf(worker.id));
      const before = stored();
      for (const [, command, args] of authoring) {
        expect((await api.post(hubPath(command), args, "unknown")).json()).toMatchObject({ ok: false, code: "unauthorized" });
        expect((await api.post(hubPath(command), args, workerToken)).json()).toMatchObject({ ok: false, code: "forbidden" });
      }
      for (const [command, args] of [
        ["graph.create", {}], ["graph.create", { specJson: "" }], ["graph.create", { specJson: { steps: [] } }],
        ["graph.create", { specJson: "{}", force: true }], ["graph.create", { specJson: "x".repeat(MAX_GRAPH_SPEC_BYTES + 1) }],
        ["graph.patch", {}], ["graph.patch", { graphId: "1", specJson: "{}" }], ["graph.patch", { graphId: 1, specJson: "{}", addSteps: [] }],
      ] as const) {
        expect((await api.post(hubPath(command), args)).json(), JSON.stringify(args).slice(0, 80)).toMatchObject({ ok: false, code: "invalid" });
      }
      expect((await api.post(ROUTER_DISPATCH_AGENT_PATH, { op: "graph-create", device: "local", specJson: "{}" })).json()).toMatchObject({ ok: false, code: "invalid" });
      expect(stored()).toEqual(before);
      expect(api.prepared()).toBe(0);
    } finally {
      await api.app.close();
    }
  });

  it.each([
    ["graph", "create", "--title", "New", "--stdin"], ["graph", "create", "--json-file", "spec.json"], ["graph", "create"],
    ["graph", "patch", "1", "--stdin"], ["graph", "patch", "--graph", "1", "--stdin"], ["help", "graph", "patch"],
  ])("the command pipe exits non-zero for: %s %s %s", async (...argv) => {
    oldGraph();
    const api = countedApi();
    try {
      const before = stored();
      const { exitCode, stdout, stderr } = (await api.post("/hub/cli", { argv, cwd: f.folder, stdinUtf8: spec({ steps: [step] }) })).json();
      expect({ exitCode, stdout }).toEqual({ exitCode: HUB_EXIT.usage, stdout: "" });
      expect(stderr).toContain(GRAPH_AUTHORING_RETIRED);
      expect(stored()).toEqual(before);
      expect(api.prepared()).toBe(0);
    } finally {
      await api.app.close();
    }
  });
});

it("refuses an independent slot before preparing, and names the queue as the replacement", async () => {
  const api = countedApi();
  try {
    const args = { title: "Job", task: "Run", noWorktree: true };
    const before = stored();
    const reply = await api.post(hubPath("worker.start"), { ...args, slot: "lab" });
    expect(reply.json()).toEqual({ ok: false, code: "invalid", message: expect.stringContaining(INDEPENDENT_SLOT_RETIRED) });
    expect(INDEPENDENT_SLOT_RETIRED).toContain("--queue");
    expect(stored()).toEqual(before);
    expect(api.prepared()).toBe(0);
    expect((await api.post(hubPath("worker.start"), args)).statusCode).toBe(200);
    expect(api.prepared()).toBeGreaterThan(0);
  } finally {
    await api.app.close();
  }
});

it("announces the end of task graphs only while the project still has one running", () => {
  const status = () => f.hub("status", {}).text;
  expect(status()).not.toContain(GRAPH_SUNSET_NOTICE);
  const graphId = oldGraph();
  expect(status()).toContain(GRAPH_SUNSET_NOTICE);
  f.hub("graph.cancel", { graphId });
  expect(status()).not.toContain(GRAPH_SUNSET_NOTICE);
});

it("still runs an old graph to its end through ordinary commands", async () => {
  const graphId = insertSeedGraph(f.db, f.pm.sessionId, { title: "Old", goal: "Finish", steps: [
    { key: "begin", title: "Begin" },
    { key: "design", title: "Design", brief: "Write the plan", vendor: "claude", confirm: true },
    { key: "build", title: "Build", brief: "Build it", vendor: "claude", slot: "lab" },
    { key: "choose", title: "Choose" },
    { key: "extra", title: "Extra" },
  ] });
  const rival = insertSeedGraph(f.db, f.pm.sessionId, { title: "Rival", steps: [
    { key: "wait", title: "Wait" }, { key: "use", title: "Use", brief: "Use the lab", vendor: "claude", slot: "lab" },
  ] });
  const show = (id = graphId) => new Map(f.hub("graph.show", { graphId: id }).data.graph.nodes.map((node) => [node.key, node]));
  const report = async (workerId: number, summary: string) => {
    const at = f.now();
    f.begin(workerId);
    f.emit(workerId, { type: "agent.text", uuid: `report-${workerId}`, text: reportBlock({ status: "做完了", summary }), at });
    f.end(workerId);
    await f.ledger.settleDriverEvents();
  };

  f.hub("graph.skip", { graphId, nodeKey: "begin" });
  const design = show().get("design")!.activeWorkerId!;
  await report(design, "Plan ready");
  expect(show().get("design")).toMatchObject({ status: "waiting", waitingFor: "pm", activeWorkerId: design });

  // Hand the checkpoint to another Worker, then release it.
  const next = f.hub("worker.start", { graphId, node: "design", noWorktree: true }).data.worker!.id;
  expect(next).not.toBe(design);
  await report(next, "Plan ready again");
  f.hub("graph.done", { graphId, nodeKey: "design" });
  const build = show().get("build")!.activeWorkerId!;
  expect(build).toBeTypeOf("number");

  // The other graph queues for the same slot and starts once it is free.
  f.hub("graph.skip", { graphId: rival, nodeKey: "wait" });
  expect(show(rival).get("use")).toMatchObject({ status: "pending", activeWorkerId: null, slot: "lab", slotQueue: { position: 1 } });
  await report(build, "Built");
  expect(show().get("build")!.status).toBe("done");
  expect(show(rival).get("use")!.activeWorkerId).toBeTypeOf("number");

  const card = f.hub("ask", { graphId, node: "choose", text: "Ship now?", options: ["Yes", "No"] }).data.messageId;
  f.ledger.decideTaskNode(graphId, "choose", { clientId: "answer", askMessageId: card, choice: "Yes" });
  expect(askOf(f.ledger.getMessage(card)!)).toMatchObject({ answered: true });
  expect(show().get("choose")).toMatchObject({ status: "done", decision: { choice: "Yes" } });
  f.hub("graph.skip", { graphId, nodeKey: "extra" });
  expect(f.hub("graph.finish", { graphId, summary: "Shipped" }).data.graph.status).toBe("completed");
  expect(f.hub("graph.cancel", { graphId: rival }).data.graph.status).toBe("cancelled");
  expect(f.hub("graph.list", { all: true }).data.graphs.map((graph) => graph.id).sort((a, b) => a - b)).toEqual([graphId, rival]);
});
