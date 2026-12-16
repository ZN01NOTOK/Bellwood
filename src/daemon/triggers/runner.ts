import {
  MAX_TASK_BYTES, TRIGGER_CRASH_BACKOFF_MAX_MS, TRIGGER_CRASH_BACKOFF_MIN_MS, TRIGGER_CRASH_MAX_STREAK,
  TRIGGER_CRASH_STABLE_MS, TRIGGER_STDERR_TAIL_BYTES, TRIGGER_TICK_MS, TRIGGERS_RUNNING_PROCS_MAX,
} from "../../shared/limits.ts";
import { formatTriggerWakeMessage, nextTriggerTime, parseTriggerClock, triggerBatch } from "../../shared/trigger.ts";
import type { TriggerExit, TriggerJob } from "./launch.ts";

export interface ActiveTrigger {
  id: number;
  // Changes on edit or reactivation, never on delivery.
  revision: number;
  pmId: number;
  command: string;
  body: string;
  cwd: string | null;
  once: boolean;
  expiresAt: number | null;
  nextFireAt: number | null;
  lastFireAt: number | null;
  maxPerHour?: number;
}

interface Change {
  status?: "completed" | "expired" | "failed";
  nextFireAt?: number | null;
  lastFireAt?: number;
  message?: string;
}

interface RunnerOptions {
  active(): readonly ActiveTrigger[];
  // Atomically enqueue to rule.pmId and update only the still-active revision, throwing on storage failure.
  commit(rule: ActiveTrigger, change: Change): void;
  isTargetBusy(pmId: number): boolean;
  hasPendingMessage(id: number): boolean;
  run(job: TriggerJob): Promise<TriggerExit>;
  now?: () => number;
  log?: (message: string) => void;
}

interface CommandState {
  revision: number;
  batch: ReturnType<typeof triggerBatch>;
  crashes: number;
  retryAt: number;
  terminal?: Change;
}

interface Running {
  controller: AbortController;
  done: Promise<void>;
}

function failure(error: unknown): TriggerExit {
  const message = error instanceof Error ? error.message : String(error);
  return { code: null, stderr: Buffer.from(message).subarray(-TRIGGER_STDERR_TAIL_BYTES).toString(), runtimeMs: 0 };
}

function clockChange(rule: ActiveTrigger, clock: NonNullable<ReturnType<typeof parseTriggerClock>>, now: number): Change | null {
  const scheduledAt = nextTriggerTime(clock, now, rule.nextFireAt === null ? undefined : {
    nextFireAt: rule.nextFireAt, lastFireAt: rule.lastFireAt,
  });
  if (scheduledAt > now) return scheduledAt === rule.nextFireAt ? null : { nextFireAt: scheduledAt };
  const completed = clock.kind === "after" || rule.once;
  return {
    ...(completed ? { status: "completed" } : {}),
    nextFireAt: completed ? null : nextTriggerTime(clock, now),
    lastFireAt: now,
    message: formatTriggerWakeMessage(rule.id, rule.body, { kind: "clock", now, scheduledAt }),
  };
}

export function createTriggerRunner(options: RunnerOptions) {
  const now = options.now ?? Date.now;
  const states = new Map<number, CommandState>();
  const running = new Map<number, Running>();
  let timer: NodeJS.Timeout | undefined;
  let closed = false;

  function guarded(action: () => void) {
    try {
      action();
    } catch (error) {
      (options.log ?? console.error)(`触发器处理失败：${String(error)}`);
    }
  }

  function expired(rule: ActiveTrigger, at: number) {
    return rule.expiresAt !== null && rule.expiresAt <= at;
  }

  function settle(rule: ActiveTrigger, state: CommandState) {
    if (!state.terminal) return;
    options.commit(rule, state.terminal);
    states.delete(rule.id);
  }

  function receive(rule: ActiveTrigger, state: CommandState, controller: AbortController, line: string) {
    if (closed || controller.signal.aborted || state.terminal) return;
    const at = now();
    if (expired(rule, at)) {
      controller.abort();
      return;
    }
    if (!rule.once) {
      state.batch.push(line, at);
      return;
    }
    state.terminal = {
      status: "completed", lastFireAt: at,
      message: formatTriggerWakeMessage(rule.id, rule.body, { kind: "output", batch: { lines: [line], limited: 0, omitted: 0 } }),
    };
    controller.abort();
    guarded(() => settle(rule, state));
  }

  function finish(rule: ActiveTrigger, state: CommandState, result: TriggerExit, launchError: boolean) {
    const at = now();
    if (expired(rule, at)) {
      state.terminal = { status: "expired" };
    } else {
      if (!rule.once) {
        state.crashes = result.runtimeMs >= TRIGGER_CRASH_STABLE_MS ? 0 : state.crashes + 1;
        if (state.crashes < TRIGGER_CRASH_MAX_STREAK) {
          const delay = TRIGGER_CRASH_BACKOFF_MIN_MS * 2 ** Math.max(0, state.crashes - 1);
          state.retryAt = at + Math.min(TRIGGER_CRASH_BACKOFF_MAX_MS, delay);
          return;
        }
      }
      const failed = !rule.once || launchError;
      state.terminal = {
        status: failed ? "failed" : "completed", lastFireAt: at,
        message: formatTriggerWakeMessage(rule.id, rule.body, { kind: failed ? "failed" : "exit", ...result }),
      };
    }
    settle(rule, state);
  }

  async function execute(rule: ActiveTrigger, state: CommandState, controller: AbortController) {
    let result: TriggerExit;
    let launchError = false;
    try {
      if (!rule.cwd) throw new Error("缺少项目主文件夹，无法执行触发命令");
      result = await options.run({
        id: rule.id, cwd: rule.cwd, command: rule.command, signal: controller.signal,
        onLine: (line) => receive(rule, state, controller, line),
      });
    } catch (error) {
      launchError = true;
      result = failure(error);
    }
    if (!closed && !controller.signal.aborted) guarded(() => finish(rule, state, result, launchError));
  }

  function visit(rule: ActiveTrigger, at: number) {
    const { id } = rule;
    const previous = states.get(id);
    if (previous?.terminal) return settle(rule, previous);
    if (expired(rule, at)) {
      running.get(id)?.controller.abort();
      states.delete(id);
      options.commit(rule, { status: "expired" });
      return;
    }
    if (!rule.body.trim() || Buffer.byteLength(rule.body) > MAX_TASK_BYTES) throw new Error("触发器任务说明为空或过长");
    const clock = parseTriggerClock(rule.command);
    if (clock) {
      const change = clockChange(rule, clock, at);
      if (change) options.commit(rule, change);
      return;
    }
    const state = previous ?? { revision: rule.revision, batch: triggerBatch(rule.maxPerHour), crashes: 0, retryAt: 0 };
    states.set(id, state);
    state.batch.flush(at, () => options.isTargetBusy(rule.pmId) || options.hasPendingMessage(id), (batch) => {
      options.commit(rule, { lastFireAt: at, message: formatTriggerWakeMessage(id, rule.body, { kind: "output", batch }) });
    });
    if (running.has(id) || at < state.retryAt || running.size >= TRIGGERS_RUNNING_PROCS_MAX) return;
    const controller = new AbortController();
    const entry = { controller, done: Promise.resolve() };
    running.set(id, entry);
    entry.done = execute(rule, state, controller).finally(() => running.delete(id));
  }

  function tick() {
    if (closed) return;
    guarded(() => {
      const active = options.active();
      const revisions = new Map(active.map((rule) => [rule.id, rule.revision]));
      for (const [id, state] of states) {
        if (revisions.get(id) === state.revision) continue;
        running.get(id)?.controller.abort();
        states.delete(id);
      }
      const at = now();
      for (const rule of active) guarded(() => visit(rule, at));
    });
  }

  return {
    start() {
      if (closed || timer) return;
      timer = setInterval(tick, TRIGGER_TICK_MS);
      timer.unref();
      tick();
    },
    tick,
    runningIds: () => new Set(running.keys()),
    async close() {
      closed = true;
      clearInterval(timer);
      states.clear();
      for (const entry of running.values()) entry.controller.abort();
      await Promise.all([...running.values()].map((entry) => entry.done));
    },
  };
}
