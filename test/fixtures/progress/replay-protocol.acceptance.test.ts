import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { progressFrames } from "./load.ts";
import {
  createAcpTurnReplayer,
  isAgentJsonRpcRequest,
  type JsonRpcReplyFrame,
  type JsonRpcRequestFrame,
} from "./replay-protocol.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");

describe("ACP progress replay protocol acceptance tests (fail before implementation)", () => {
  it("S2a: isAgentJsonRpcRequest distinguishes bidirectional requests from notifications, responses, and malformed frames", () => {
    expect(isAgentJsonRpcRequest({ jsonrpc: "2.0", id: 0, method: "cursor/update_todos", params: {} })).toBe(true);
    expect(isAgentJsonRpcRequest({ jsonrpc: "2.0", id: "req-1", method: "cursor/create_plan" })).toBe(true);
    expect(isAgentJsonRpcRequest({ jsonrpc: "2.0", method: "session/update", params: {} })).toBe(false);
    expect(isAgentJsonRpcRequest({ jsonrpc: "2.0", id: 0, result: {} })).toBe(false);
    expect(isAgentJsonRpcRequest({ jsonrpc: "2.0", id: null, method: "cursor/create_plan" })).toBe(false);
    expect(isAgentJsonRpcRequest({ jsonrpc: "2.0", id: Number.NaN, method: "cursor/create_plan" })).toBe(false);
    expect(isAgentJsonRpcRequest({ jsonrpc: "2.0", id: 0, method: "" })).toBe(false);
    expect(isAgentJsonRpcRequest(null)).toBe(false);
    expect(isAgentJsonRpcRequest("not-an-object")).toBe(false);
  });

  it("S2b: createAcpTurnReplayer sequences concatenated Cursor fixtures with duplicate ids one request at a time and logs every reply before resolving", async () => {
    const todoFrames = progressFrames<unknown>("cursor-todo.live.jsonl");
    const planFrames = progressFrames<unknown>("cursor-create-plan.live.jsonl");
    const combined = [...todoFrames, ...planFrames];

    const sent: unknown[] = [];
    const logged: JsonRpcReplyFrame[] = [];
    let inFlightRequests = 0;
    let maxInFlightRequests = 0;
    const replyOrder: string[] = [];

    const replayer = createAcpTurnReplayer({
      send: (frame) => {
        sent.push(frame);
        if (isAgentJsonRpcRequest(frame)) {
          inFlightRequests += 1;
          maxInFlightRequests = Math.max(maxInFlightRequests, inFlightRequests);
          const req: JsonRpcRequestFrame = frame;
          const result =
            req.method === "cursor/create_plan"
              ? { outcome: { outcome: "rejected", reason: "Interactive plan approval is disabled in unattended Bellwood sessions." } }
              : {};
          // Deliver replies asynchronously across microtask + macrotask turns without fixed sleep durations.
          const deliver = () => {
            inFlightRequests -= 1;
            replyOrder.push(`${req.method}#${String(req.id)}`);
            replayer.onClientReply({ jsonrpc: "2.0", id: req.id, result });
          };
          if (req.method === "cursor/create_plan") {
            setImmediate(() => setImmediate(deliver));
          } else {
            queueMicrotask(deliver);
          }
        }
      },
      onReplyLogged: (reply) => {
        logged.push(reply);
      },
    });

    await replayer.replayTurn(combined);

    expect(maxInFlightRequests).toBe(1);
    expect(inFlightRequests).toBe(0);
    expect(replyOrder).toEqual([
      "cursor/update_todos#0",
      "cursor/update_todos#1",
      "cursor/update_todos#2",
      "cursor/create_plan#0",
      "cursor/create_plan#1",
      "cursor/create_plan#2",
    ]);
    expect(logged).toHaveLength(6);
    expect(logged).toContainEqual({ jsonrpc: "2.0", id: 0, result: {} });
    expect(logged).toContainEqual({
      jsonrpc: "2.0",
      id: 0,
      result: { outcome: { outcome: "rejected", reason: "Interactive plan approval is disabled in unattended Bellwood sessions." } },
    });
    expect(sent.filter(isAgentJsonRpcRequest)).toHaveLength(6);
  });

  it("S2c: supports two consecutive turns and rejects cleanly on mid-turn abort", async () => {
    const turn1 = progressFrames<unknown>("cursor-turn-1.live.jsonl");
    const turn2 = progressFrames<unknown>("cursor-turn-2.live.jsonl");
    const logged: JsonRpcReplyFrame[] = [];

    const replayer = createAcpTurnReplayer({
      send: (frame) => {
        if (isAgentJsonRpcRequest(frame)) {
          setImmediate(() => replayer.onClientReply({ jsonrpc: "2.0", id: frame.id, result: {} }));
        }
      },
      onReplyLogged: (reply) => logged.push(reply),
    });

    await replayer.replayTurn(turn1);
    expect(logged.map((entry) => entry.id)).toEqual([0, 1]);
    await replayer.replayTurn(turn2);
    expect(logged.map((entry) => entry.id)).toEqual([0, 1, 2, 3]);

    const abortReplayer = createAcpTurnReplayer({
      send: () => {},
      onReplyLogged: () => {},
    });
    const pending = abortReplayer.replayTurn([{ jsonrpc: "2.0", id: 9, method: "cursor/create_plan", params: {} }]);
    abortReplayer.abort(new Error("stdin closed"));
    await expect(pending).rejects.toThrow("stdin closed");
  });

  it("S2d: progress-pipeline.test.ts uses the causal TypeScript replay CLI and deletes replay-cli.cjs", () => {
    const pipelineTest = readFileSync(resolve(REPO_ROOT, "src/daemon/progress-pipeline.test.ts"), "utf8");
    expect(pipelineTest).not.toContain("replay-cli.cjs");
    expect(pipelineTest).toContain("replay-cli.ts");
    expect(existsSync(resolve(REPO_ROOT, "test/fixtures/progress/replay-cli.cjs"))).toBe(false);
    expect(existsSync(resolve(REPO_ROOT, "test/fixtures/progress/replay-cli.ts"))).toBe(true);
  });
});

describe("Unchanged-rule regression tests for Cursor progress replay (must pass before and after implementation)", () => {
  it("R2: Cursor blocking-request policy and recorded progress fixtures remain intact", () => {
    const cursorDriver = readFileSync(resolve(REPO_ROOT, "src/vendors/cursor/driver.ts"), "utf8");
    expect(cursorDriver).toContain("Interactive plan approval is disabled in unattended Bellwood sessions.");
    const todos = progressFrames<{ method?: string; id?: number }>("cursor-todo.live.jsonl");
    const plans = progressFrames<{ method?: string; id?: number }>("cursor-create-plan.live.jsonl");
    expect(todos.filter((f) => f.method === "cursor/update_todos").map((f) => f.id)).toEqual([0, 1, 2]);
    expect(plans.filter((f) => f.method === "cursor/create_plan").map((f) => f.id)).toEqual([0, 1, 2]);
  });
});
