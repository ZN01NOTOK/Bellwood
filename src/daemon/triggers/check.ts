import type { TriggerEventKey, TriggerEventRule } from "../../shared/trigger-event.ts";
import {
  TRIGGER_CHECK_PENDING, TRIGGER_CHECK_PENDING_PER_PM, TRIGGER_CHECK_RUNNING, TRIGGER_CHECK_RUNNING_PER_PM, TRIGGER_EVENT_SOURCE_MAX_CHARS,
} from "../../shared/limits.ts";
import { checkInput, type CheckFacts, type CheckResult } from "./check-protocol.ts";
import type { CheckLaunch } from "./check-process.ts";

type CheckRule = Pick<TriggerEventRule, "revision" | "expiresAt"> & { command: string; cwd: string | null };

interface CheckOptions {
  now?: () => number;
  /** Return null unless the PM, active rule, source and permission are still valid. */
  current(key: Readonly<TriggerEventKey>): CheckRule | null;
  run(job: CheckLaunch): Promise<CheckResult>;
}

export interface CheckOutcome {
  result: CheckResult;
  waitMs: number;
  runtimeMs: number;
}

interface Entry {
  key: TriggerEventKey;
  releaseReceipt?: () => void;
  launchCwd?: string | null;
  cleanup?: Promise<unknown>;
  input: string;
  queued: number;
  resolve(outcome: CheckOutcome): void;
}

interface Running {
  controller: AbortController;
  done: Promise<void>;
}

export function createCheckRunner(options: CheckOptions) {
  const pending = new Map<number, Entry[]>();
  const running = new Map<Entry, Running>();
  let waiting = 0;
  let stopped = false;

  function current(key: TriggerEventKey) {
    const rule = options.current(key);
    if (!rule || rule.revision !== key.revision || (rule.expiresAt !== null && !(rule.expiresAt > (options.now ?? Date.now)()))) return null;
    return rule;
  }

  async function execute(entry: Entry, signal: AbortSignal): Promise<CheckResult> {
    const { key, input } = entry;
    if (signal.aborted) return { result: "cancelled" };
    const rule = current(key);
    if (!rule) return { result: "stale" };
    const { cwd, command } = rule;
    entry.launchCwd = cwd;
    const valid = () => {
      const next = current(key);
      return next?.cwd === cwd && next.command === command;
    };
    const result = await options.run({
      id: key.triggerId, command, cwd, input, signal, current: valid,
      retainUntil(cleanup) { entry.cleanup = cleanup; },
    });
    if (signal.aborted) return { result: "cancelled" };
    return valid() ? result : { result: "stale" };
  }

  async function processEntry(entry: Entry, controller: AbortController) {
    const start = performance.now();
    let result: CheckResult;
    try {
      result = await execute(entry, controller.signal);
    } catch {
      result = { result: "failed", reason: "validation" };
    }
    if (controller.signal.aborted) result = { result: "cancelled" };
    entry.resolve({ result, waitMs: start - entry.queued, runtimeMs: performance.now() - start });
    if (entry.cleanup) await Promise.allSettled([entry.cleanup]);
    // Let the ledger's completion handler settle the receipt before reusing its slot.
    else if (entry.releaseReceipt) await Promise.resolve();
    running.delete(entry);
    const queue = pending.get(entry.key.pmId);
    if (queue) {
      pending.delete(entry.key.pmId);
      pending.set(entry.key.pmId, queue);
    }
    dispatch();
  }

  function dispatch() {
    if (stopped) return;
    for (const [pmId, queue] of pending) {
      if (running.size >= TRIGGER_CHECK_RUNNING) break;
      if ([...running.keys()].filter((item) => item.key.pmId === pmId).length >= TRIGGER_CHECK_RUNNING_PER_PM) continue;
      const entry = queue.shift()!;
      waiting--;
      if (!queue.length) pending.delete(pmId);
      const controller = new AbortController();
      // Reserve capacity synchronously, but keep sandbox startup out of the source transaction.
      const done = new Promise<void>((resolve) => setImmediate(resolve)).then(() => processEntry(entry, controller));
      running.set(entry, { controller, done });
    }
  }

  function enqueue(key: TriggerEventKey, facts: CheckFacts, admitted?: () => () => void): Promise<CheckOutcome> {
    const immediate = (result: CheckResult) => Promise.resolve({ result, waitMs: 0, runtimeMs: 0 });
    if (stopped) return immediate({ result: "cancelled" });
    const { triggerId, pmId, revision, sourceId, kind, workerId, sourceMessageId, groupId } = key;
    const queue = pending.get(pmId) ?? [];
    if (waiting >= TRIGGER_CHECK_PENDING || queue.length >= TRIGGER_CHECK_PENDING_PER_PM) return immediate({ result: "overloaded" });
    let input: string;
    try {
      const { event } = facts;
      if (!sourceId || sourceId.length > TRIGGER_EVENT_SOURCE_MAX_CHARS || kind !== event.kind
        || (workerId !== undefined && workerId !== event.workerId) || (groupId !== undefined && groupId !== event.groupId)
        || (sourceMessageId !== undefined && sourceMessageId !== event.messageId)) return immediate({ result: "failed", reason: "input" });
      input = checkInput(facts);
    } catch {
      return immediate({ result: "failed", reason: "input" });
    }
    return new Promise((resolve) => {
      const releaseReceipt = admitted?.();
      queue.push({
        key: { triggerId, pmId, revision, sourceId, kind, workerId, sourceMessageId, groupId },
        input, queued: performance.now(), resolve, releaseReceipt,
      });
      pending.set(pmId, queue);
      waiting++;
      dispatch();
    });
  }

  async function cancel(matches: (key: Readonly<TriggerEventKey>, launchCwd?: string | null) => boolean) {
    for (const [pmId, queue] of pending) {
      const kept = queue.filter((entry) => {
        if (!matches(entry.key)) return true;
        entry.releaseReceipt?.();
        entry.resolve({ result: { result: "cancelled" }, waitMs: performance.now() - entry.queued, runtimeMs: 0 });
        waiting--;
        return false;
      });
      if (kept.length) pending.set(pmId, kept);
      else pending.delete(pmId);
    }
    const cleanup = [];
    for (const [entry, active] of running) {
      if (!matches(entry.key, entry.launchCwd)) continue;
      active.controller.abort();
      cleanup.push(active.done);
    }
    await Promise.all(cleanup);
  }

  return {
    enqueue, cancel,
    runningIds: () => new Set([...running.keys()].map(({ key }) => key.triggerId)),
    stop() {
      stopped = true;
      return cancel(() => true);
    },
  };
}
