import { afterEach, describe, expect, it } from "vitest";
import { ROUTER_REPLY_MAX_CHARS, bundledModelCatalog, vendorSpec } from "../../shared/index.ts";
import { workerOpsFixture } from "../ledger/test-helpers.ts";
import { createRouterDispatcher, type RouterDispatcher } from "./dispatcher.ts";
import { createRouterSandboxGuard } from "./sandbox.ts";
import { createLocalTargetPort, createRouterTargetRegistry, RouterTargetError, type RouterTargetOp } from "./target-port.ts";

const firstRetry = { retryId: "retry-1", fromRetryId: null };
const catalog = bundledModelCatalog("claude");
const preset = vendorSpec("claude").models.routerDefault;

function fixture() {
  const f = workerOpsFixture();
  const first = f.pm;
  const second = f.ledger.createPm({ name: "PM Two", vendor: "claude", persona: "" });
  f.ledger.updateRouterSettings({ vendor: "claude", model: null, effort: null });
  const dispatchers: RouterDispatcher[] = [];
  const targetCalls: RouterTargetOp[] = [];
  const h = {
    turns: 0,
    deviceId: "00000000-0000-0000-0000-000000000001",
    reply: "Sent",
    partial: "",
    timeout: false,
    recipients: [first.pm.id],
    failPlanning: false,
    loseTargetResponse: false,
    wrongReceipt: false,
  };

  function openDispatcher() {
    const localPort = createLocalTargetPort({ deviceId: h.deviceId, deviceName: "Device", ledger: f.ledger });
    const registry = createRouterTargetRegistry({
      localPort: {
        ...localPort,
        async executeOp(op) {
          targetCalls.push(op);
          const result = await localPort.executeOp(op);
          if (h.loseTargetResponse) throw new RouterTargetError("device_timeout", "Target response lost");
          if (h.wrongReceipt && result.kind === "pm.forward") return { ...result, pmId: second.pm.id };
          return result;
        },
      },
    });
    const sandboxGuard = createRouterSandboxGuard();
    const dispatcher: RouterDispatcher = createRouterDispatcher({
      ledger: f.ledger,
      sandboxGuard,
      targetRegistry: registry,
      models: { list: async () => [{
        ...catalog,
        availability: "available",
        source: "vendor",
        defaultModelId: preset.model,
        models: [{ id: preset.model, label: "Claude", description: null, efforts: ["low", "medium", "high"] }],
      }] },
      resolveAttachment: () => null,
      runTurn: async (request) => {
        const sessionId = ++h.turns;
        const end = request.onSession?.(sessionId);
        try {
          if (h.timeout) return { ok: false, reason: "timeout", error: "Timeout", partialText: h.partial, durationMs: 1 };
          const commandId = sandboxGuard.commandOf(sessionId);
          if (commandId === null || h.failPlanning) throw new Error("Planning interrupted");
          const outcomes = await Promise.allSettled(h.recipients.map((pmId) =>
            dispatcher.handleAgentDispatch(sessionId, commandId, { op: "pm", device: "self", pmId, verbatim: true }),
          ));
          if (outcomes.some((outcome) => outcome.status === "rejected")) throw new Error("Dispatch interrupted");
          return { ok: true, text: h.reply, usage: null, durationMs: 1 };
        } catch (error) {
          return { ok: false, reason: "error", error: String(error), partialText: h.partial, durationMs: 1 };
        } finally {
          end?.();
        }
      },
    });
    dispatchers.push(dispatcher);
    return dispatcher;
  }

  return {
    ...f, first, second, h, targetCalls, openDispatcher,
    messages: () => f.db.all<{ id: number; conversationId: number; text: string }>(
      "SELECT id, conversation_id AS conversationId, text FROM messages WHERE sender = 'user' ORDER BY id",
    ),
    failReceiptWrites: () => f.db.run(`CREATE TRIGGER test_router_receipt_fault BEFORE UPDATE OF dispatched_json ON router_commands
      WHEN NEW.dispatched_json IS NOT NULL BEGIN SELECT RAISE(ABORT, 'injected receipt write failure'); END`),
    restoreReceiptWrites: () => f.db.run("DROP TRIGGER test_router_receipt_fault"),
    async close() {
      for (const dispatcher of dispatchers) await dispatcher.close();
      await f.close();
    },
  };
}

describe("Router delivery recovery", () => {
  const fixtures: ReturnType<typeof fixture>[] = [];
  it("pins the resolved target and body before preparing a typed forward", async () => {
    const f = setup();
    f.db.run(`CREATE TRIGGER fail_prepare BEFORE UPDATE OF plan_json ON router_commands
      WHEN json_extract(NEW.plan_json, '$.deliveries') IS NOT NULL BEGIN SELECT RAISE(ABORT, 'prepare failed'); END`);
    const failed = await f.openDispatcher().submitCommand({ clientId: "typed", text: `@pm#${f.first.pm.id}  @keep 0007` });
    expect(failed).toMatchObject({ status: "failed", plan: { target: { deviceId: f.h.deviceId, pmId: f.first.pm.id } } });
    expect(f.messages()).toEqual([]);
    f.db.run("DROP TRIGGER fail_prepare");
    await f.openDispatcher().retryCommand(failed.id, firstRetry);
    expect(f.messages()).toMatchObject([{ conversationId: f.first.conversation.id, text: "@keep 0007" }]);
    expect(f.h.turns).toBe(0);
  });

  it("rejects another PM's receipt and recovers the original request once", async () => {
    const f = setup();
    f.h.wrongReceipt = true;
    const dispatcher = f.openDispatcher();
    const failed = await dispatcher.submitCommand({ clientId: "wrong", text: "Check", target: { pmId: f.first.pm.id } });
    expect(failed).toMatchObject({ status: "failed", dispatched: null });
    f.h.wrongReceipt = false;
    const result = await dispatcher.retryCommand(failed.id, firstRetry);
    expect(result.dispatched).toMatchObject([{ pmId: f.first.pm.id }]);
    expect(f.targetCalls).toEqual([f.targetCalls[0], f.targetCalls[0]]);
    expect(f.messages()).toMatchObject([{ conversationId: f.first.conversation.id, text: "Check" }]);
  });
  function setup() {
    const f = fixture();
    fixtures.push(f);
    return f;
  }
  afterEach(async () => {
    for (const f of fixtures.splice(0)) await f.close();
  });

  it("allows a normal retry to replan when no target operation was attempted", async () => {
    const f = setup();
    const dispatcher = f.openDispatcher();
    f.h.failPlanning = true;
    const failed = await dispatcher.submitCommand({ clientId: "no-delivery", text: "Send this" });
    expect(failed.status).toBe("failed");
    expect(f.messages()).toEqual([]);

    f.h.failPlanning = false;
    f.h.recipients = [f.second.pm.id];
    const result = await dispatcher.retryCommand(failed.id, firstRetry);
    expect(result).toMatchObject({ status: "dispatched", dispatched: [{ pmId: f.second.pm.id, pmCreatedAt: f.second.pm.createdAt }] });
    expect(f.h.turns).toBe(2);
    expect(f.messages()).toMatchObject([{ conversationId: f.second.conversation.id, text: "Send this" }]);
  });

  it("ties regenerated answers to their own cards, rejecting an older outcome after a retry", async () => {
    const f = setup();
    f.h.timeout = true;
    f.h.partial = "[[P1/G12]] [[P2/G";
    const first = await f.openDispatcher().submitCommand({ clientId: "regen", text: "status" });
    expect(first.plan?.referenceSources?.P1?.deviceId).toBe(f.h.deviceId);
    f.h.timeout = false;
    f.h.recipients = [];
    f.h.deviceId = "00000000-0000-0000-0000-000000000002";
    f.h.reply = "[[P1/Worker #19]]";
    const second = await f.openDispatcher().retryCommand(first.id, firstRetry);
    expect(second.plan).toMatchObject({ reply: f.h.reply, referenceSources: { P1: { deviceId: f.h.deviceId } } });
    expect(() => f.ledger.updateRouterCommand(first.id, { expectedRetryId: null, status: "failed", plan: first.plan })).toThrow(/重试/);
    expect(f.ledger.getRouterCommand(first.id)?.plan).toEqual(second.plan);
    expect(f.ledger.snapshot().router.commands[0]?.plan).toEqual(second.plan);
    expect(f.ledger.listRouterCommands().commands[0]?.plan).toEqual(second.plan);
  });

  it("resumes a failed delivery without changing the truncated reply or its source", async () => {
    const f = setup();
    f.h.partial = "[[P1/G12]]" + "x".repeat(ROUTER_REPLY_MAX_CHARS);
    f.failReceiptWrites();
    const failed = await f.openDispatcher().submitCommand({ clientId: "resume", text: "send" });
    expect(failed.plan).toMatchObject({ replyTruncated: true, referenceVersion: 1, referenceSources: { P1: { deviceId: f.h.deviceId } } });
    f.restoreReceiptWrites();
    f.h.deviceId = "00000000-0000-0000-0000-000000000002";
    const resumed = await f.openDispatcher().retryCommand(failed.id, firstRetry);
    expect(resumed.status).toBe("dispatched");
    expect(resumed.plan).toMatchObject({ reply: failed.plan!.reply, replyTruncated: true, referenceVersion: 1, referenceSources: failed.plan!.referenceSources });
    expect(f.h.turns).toBe(1);
  });

  it.each(["planned", "direct"])("finishes only the receipt after a %s delivery has committed", async (track) => {
    const f = setup();
    const dispatcher = f.openDispatcher();
    f.failReceiptWrites();
    const accepted = await dispatcher.submitCommand({
      clientId: "receipt-failure",
      text: "Send this",
      ...(track === "direct" ? { target: { pmId: f.first.pm.id } } : {}),
    }, { background: true });
    await expect.poll(() => f.ledger.getRouterCommand(accepted.id)?.status).toBe("failed");
    const before = f.messages();
    expect(before).toMatchObject([{ conversationId: f.first.conversation.id, text: "Send this" }]);
    expect(f.ledger.getRouterCommand(accepted.id)?.dispatched).toBeNull();

    f.restoreReceiptWrites();
    f.h.recipients = [f.second.pm.id];
    const result = await dispatcher.retryCommand(accepted.id, firstRetry);
    expect(result).toMatchObject({
      status: "dispatched", dispatched: [{ pmId: f.first.pm.id, messageId: before[0]?.id, verbatim: true }],
    });
    expect(f.h.turns).toBe(track === "planned" ? 1 : 0);
    expect(f.targetCalls).toHaveLength(1);
    expect(f.messages()).toEqual(before);
  });

  it("uses the original delivery identity after restart and a lost target response", async () => {
    const f = setup();
    const dispatcher = f.openDispatcher();
    f.h.loseTargetResponse = true;
    f.db.run(`CREATE TRIGGER test_router_stop_before_outcome BEFORE UPDATE OF status ON router_commands
      WHEN OLD.status = 'planning' AND NEW.status != 'planning'
      BEGIN SELECT RAISE(ABORT, 'injected interruption before outcome'); END`);
    await expect(dispatcher.submitCommand({ clientId: "restart", text: "Send this" })).rejects.toThrow("injected interruption");
    const stuck = f.ledger.listRouterCommands().commands[0]!;
    expect(stuck.status).toBe("planning");
    const before = f.messages();
    expect(before).toMatchObject([{ conversationId: f.first.conversation.id, text: "Send this" }]);
    await dispatcher.close();

    f.h.loseTargetResponse = false;
    f.h.recipients = [f.second.pm.id];
    f.db.run("DROP TRIGGER test_router_stop_before_outcome");
    f.ledger.recoverAfterRestart();
    const result = await f.openDispatcher().retryCommand(stuck.id, firstRetry);
    expect(result).toMatchObject({ status: "dispatched", dispatched: [{ pmId: f.first.pm.id, messageId: before[0]?.id }] });
    expect(f.h.turns).toBe(1);
    expect(f.targetCalls).toEqual([f.targetCalls[0], f.targetCalls[0]]);
    expect(f.messages()).toEqual(before);
  });

  it("recovers concurrent deliveries with a single atomic retry claim", async () => {
    const f = setup();
    const dispatcher = f.openDispatcher();
    f.h.recipients = [f.first.pm.id, f.second.pm.id];
    f.failReceiptWrites();
    const accepted = await dispatcher.submitCommand({ clientId: "concurrent", text: "Send this" }, { background: true });
    await expect.poll(() => f.ledger.getRouterCommand(accepted.id)?.status).toBe("failed");
    const before = f.messages();
    const recipients = [f.first, f.second];
    expect(before).toMatchObject(recipients.map(({ conversation }) => ({
      conversationId: conversation.id, text: "Send this",
    })));
    const receipts = recipients.map(({ pm }, i) => expect.objectContaining({
      pmId: pm.id, messageId: before[i]!.id, verbatim: true,
    }));

    f.restoreReceiptWrites();
    const [claimed, rejected] = await Promise.allSettled([
      dispatcher.retryCommand(accepted.id, firstRetry),
      dispatcher.retryCommand(accepted.id, { retryId: "competing-retry", fromRetryId: null }),
    ]);
    if (claimed.status === "rejected") throw claimed.reason;
    expect(claimed.value).toMatchObject({ status: "dispatched", plan: { retryId: firstRetry.retryId } });
    expect(claimed.value.dispatched).toHaveLength(2);
    expect(claimed.value.dispatched).toEqual(expect.arrayContaining(receipts));
    expect(rejected).toMatchObject({ status: "rejected", reason: { code: "conflict" } });
    expect(f.h.turns).toBe(1);
    expect(f.targetCalls).toHaveLength(2);
    expect(f.messages()).toEqual(before);
  });
});
