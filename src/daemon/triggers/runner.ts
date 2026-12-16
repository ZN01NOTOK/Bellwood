import {
  PROBE_EXIT_GRACE_MS, PROBE_SHUTDOWN_DRAIN_MS,
  TRIGGER_CRASH_BACKOFF_MAX_MS, TRIGGER_CRASH_BACKOFF_MIN_MS, TRIGGER_CRASH_MAX_STREAK, TRIGGER_CRASH_STABLE_MS,
  TRIGGER_RETRY_MS, TRIGGER_STDERR_TAIL_BYTES, TRIGGER_WAKE_MAX_MS, TRIGGERS_RUNNING_PROCS_MAX,
} from "../../shared/limits.ts";
import { nextTriggerTime, parseTriggerClock, type TriggerClock } from "../../shared/trigger.ts";
import { formatTriggerWakeMessage, isLateFire, triggerBatch, type TriggerEvent } from "./events.ts";
import type { TriggerExit, TriggerJob } from "./launch.ts";
import { isTransientLaunchError } from "./sandbox.ts";

export interface ActiveTrigger {
  id: number;
  // Changes on edit or reactivation, never on delivery.
  revision: number;
  pmId: number;
  graphId: number | null;
  workerId: number | null;
  name: string;
  command: string;
  body: string;
  once: boolean;
  expiresAt: number | null;
  nextFireAt: number | null;
  lastFireAt: number | null;
  maxPerHour: number;
}

export interface EndedTriggerOwner {
  owner: "pmId" | "graphId" | "workerId";
  id: number;
}

export type TriggerNotification = ActiveTrigger | number | EndedTriggerOwner;

export interface TriggerChange {
  status?: "completed" | "expired" | "failed";
  nextFireAt?: number | null;
  lastFireAt?: number;
  /** Set only for clock fires. */
  scheduledAt?: number;
  catchUp?: boolean;
  message?: string;
}

interface RunnerOptions {
  /** Loads the startup snapshot, retrying on read failure. */
  load(): readonly ActiveTrigger[];
  /** Atomically enqueues to rule.pmId and updates only the still-active revision, throwing on storage failure. */
  commit(rule: ActiveTrigger, change: TriggerChange): void;
  isTargetBusy(pmId: number): boolean;
  hasPendingMessage(id: number): boolean;
  cwdOf(pmId: number): string | null;
  run(job: TriggerJob): Promise<TriggerExit>;
  now?: () => number;
  log?: (message: string) => void;
}

interface Entry {
  rule: ActiveTrigger;
  clock: TriggerClock | null;
  batch: ReturnType<typeof triggerBatch>;
  crashes: number;
  retryAt: number;
  /** Non-zero after a storage failure: the entry rests until then, keeping its result so the command never reruns for it. */
  holdUntil: number;
  /** A due batch waits for an idle notification or an edit to this rule. */
  blocked: boolean;
  terminal?: TriggerChange;
}

interface Running {
  controller: AbortController;
  done: Promise<void>;
}

function failure(error: unknown): TriggerExit {
  const message = error instanceof Error ? error.message : String(error);
  return { code: null, stderr: Buffer.from(message).subarray(-TRIGGER_STDERR_TAIL_BYTES).toString(), runtimeMs: 0 };
}

function clockChange(rule: ActiveTrigger, clock: TriggerClock, now: number): TriggerChange | null {
  const scheduledAt = nextTriggerTime(clock, now, rule.nextFireAt === null ? undefined : {
    nextFireAt: rule.nextFireAt, lastFireAt: rule.lastFireAt,
  });
  if (scheduledAt > now) return scheduledAt === rule.nextFireAt ? null : { nextFireAt: scheduledAt };
  const completed = clock.kind === "after" || rule.once;
  return {
    ...(completed ? { status: "completed" } : {}),
    nextFireAt: completed ? null : nextTriggerTime(clock, now),
    lastFireAt: now,
    scheduledAt,
    catchUp: isLateFire(scheduledAt, now),
    message: formatTriggerWakeMessage(rule, { kind: "clock", now, scheduledAt }),
  };
}

function newEntry(rule: ActiveTrigger): Entry {
  const entry: Entry = { rule, clock: null, batch: triggerBatch(rule.maxPerHour), crashes: 0, retryAt: 0, holdUntil: 0, blocked: false };
  try {
    entry.clock = parseTriggerClock(rule.command);
  } catch (error) {
    entry.terminal = { status: "failed", message: formatTriggerWakeMessage(rule, { kind: "failed", ...failure(error) }) };
  }
  return entry;
}

const expired = (rule: ActiveTrigger, at: number): boolean => rule.expiresAt !== null && rule.expiresAt <= at;

// Command fires are identified by their time, so two in one millisecond must still differ.
const fireTime = (rule: ActiveTrigger, at: number): number => Math.max(at, (rule.lastFireAt ?? 0) + 1);

function expiryChange(entry: Entry, at: number): TriggerChange {
  const { rule, batch } = entry;
  const event: TriggerEvent | null = batch.dueAt() !== Infinity ? { kind: "output", batch: batch.snapshot() }
    : rule.once && entry.clock === null ? { kind: "expired" } : null;
  if (!event) return { status: "expired" };
  return { status: "expired", lastFireAt: fireTime(rule, at), message: formatTriggerWakeMessage(rule, event) };
}

function nextWakeOf(entry: Entry, canStart: boolean): number {
  const { rule } = entry;
  const expires = rule.expiresAt ?? Infinity;
  if (entry.holdUntil > 0) return entry.terminal ? entry.holdUntil : Math.min(expires, entry.holdUntil);
  if (entry.clock !== null) return Math.min(expires, rule.nextFireAt ?? Infinity);
  return Math.min(expires, canStart ? entry.retryAt : Infinity, entry.blocked ? Infinity : entry.batch.dueAt());
}

export function createTriggerRunner(options: RunnerOptions) {
  const now = options.now ?? Date.now;
  const entries = new Map<number, Entry>();
  const running = new Map<number, Running>();
  let timer: NodeJS.Timeout | undefined;
  let started = false;
  let closed = false;
  let loaded = false;
  let reloadAt = 0;
  let queued = false;
  let pumping = false;
  let again = false;

  const log = (error: unknown) => (options.log ?? console.error)(`触发器处理失败：${String(error)}`);

  function commit(entry: Entry, change: TriggerChange) {
    options.commit(entry.rule, change);
    if (change.status !== undefined) {
      entries.delete(entry.rule.id);
      return;
    }
    entry.rule = {
      ...entry.rule,
      ...(change.nextFireAt === undefined ? {} : { nextFireAt: change.nextFireAt }),
      ...(change.lastFireAt === undefined ? {} : { lastFireAt: change.lastFireAt }),
    };
  }

  function load(at: number) {
    if (loaded || at < reloadAt) return;
    try {
      for (const rule of options.load()) entries.set(rule.id, newEntry(rule));
      loaded = true;
    } catch (error) {
      reloadAt = at + TRIGGER_RETRY_MS;
      log(error);
    }
  }

  function stop(id: number) {
    entries.delete(id);
    running.get(id)?.controller.abort();
  }

  function notifyChanged(change: TriggerNotification) {
    if (!loaded || closed) return;
    if (typeof change === "number") {
      stop(change);
      return schedule();
    }
    if ("owner" in change) {
      for (const [id, { rule }] of entries) if (rule[change.owner] === change.id) stop(id);
      return schedule();
    }
    const { id } = change;
    const entry = entries.get(id);
    if (entry?.rule.revision !== change.revision) {
      stop(id);
      entries.set(id, newEntry(change));
    } else {
      if (entry.terminal?.status === "expired" && !expired(change, now())) {
        delete entry.terminal;
        entry.holdUntil = 0;
      }
      entry.rule = change;
      entry.blocked = false;
    }
    schedule();
  }

  const stateOf = (entry: Entry) => (entries.get(entry.rule.id) === entry ? entry : null);

  function receive(entry: Entry, controller: AbortController, line: string) {
    if (closed || controller.signal.aborted || entry.terminal || running.get(entry.rule.id)?.controller !== controller) return;
    const at = now();
    if (expired(entry.rule, at)) return pump();
    if (!entry.rule.once) {
      const due = entry.batch.dueAt();
      entry.batch.push(line, at);
      if (entry.batch.dueAt() !== due) arm();
      return;
    }
    const batch = { lines: [line], limited: 0, omitted: 0 };
    entry.terminal = {
      status: "completed", lastFireAt: fireTime(entry.rule, at),
      message: formatTriggerWakeMessage(entry.rule, { kind: "output", batch }),
    };
    controller.abort();
    pump();
  }

  function finish(entry: Entry, result: TriggerExit, launchError: "none" | "fatal" | "transient") {
    const at = now();
    const { rule } = entry;
    // Expiry is settled by the next visit, which also decides whether the PM hears about it.
    if (entry.terminal || expired(rule, at)) return;
    if ((!rule.once && launchError !== "fatal") || launchError === "transient") {
      entry.crashes = result.runtimeMs >= TRIGGER_CRASH_STABLE_MS ? 0 : entry.crashes + 1;
      if (entry.crashes < TRIGGER_CRASH_MAX_STREAK) {
        const delay = TRIGGER_CRASH_BACKOFF_MIN_MS * 2 ** Math.max(0, entry.crashes - 1);
        entry.retryAt = at + Math.min(TRIGGER_CRASH_BACKOFF_MAX_MS, delay);
        return;
      }
    }
    const failed = !rule.once || launchError !== "none";
    const event: TriggerEvent = { kind: failed ? "failed" : "exit", code: result.code, stderr: result.stderr, batch: entry.batch.snapshot() };
    entry.terminal = {
      status: failed ? "failed" : "completed", lastFireAt: fireTime(rule, at), message: formatTriggerWakeMessage(rule, event),
    };
  }

  async function execute(entry: Entry, controller: AbortController) {
    const { rule } = entry;
    let result: TriggerExit;
    let launchError: "none" | "fatal" | "transient" = "none";
    try {
      result = await options.run({
        id: rule.id, cwd: options.cwdOf(rule.pmId), command: rule.command, signal: controller.signal,
        onLine: (line) => receive(entry, controller, line),
      });
    } catch (error) {
      launchError = isTransientLaunchError(error) ? "transient" : "fatal";
      result = failure(error);
    }
    running.delete(rule.id);
    if (closed) return;
    if (!controller.signal.aborted && stateOf(entry) !== null) finish(entry, result, launchError);
    pump();
  }

  function launch(entry: Entry) {
    const { id } = entry.rule;
    const controller = new AbortController();
    const slot: Running = { controller, done: Promise.resolve() };
    running.set(id, slot);
    slot.done = execute(entry, controller);
  }

  function visit(entry: Entry, at: number) {
    const { rule } = entry;
    if (!entry.terminal && expired(rule, at)) {
      running.get(rule.id)?.controller.abort();
      entry.terminal = expiryChange(entry, at);
    }
    if (at < entry.holdUntil) return;
    entry.holdUntil = 0;
    if (entry.terminal) return commit(entry, entry.terminal);
    if (entry.clock !== null) {
      const change = clockChange(rule, entry.clock, at);
      if (change) commit(entry, change);
      return;
    }
    if (!entry.blocked) {
      const busy = () => (entry.blocked = options.isTargetBusy(rule.pmId) || options.hasPendingMessage(rule.id));
      entry.batch.flush(at, busy, (batch) => {
        commit(entry, { lastFireAt: fireTime(rule, at), message: formatTriggerWakeMessage(rule, { kind: "output", batch }) });
      });
    }
    if (!running.has(rule.id) && at >= entry.retryAt && running.size < TRIGGERS_RUNNING_PROCS_MAX) launch(entry);
  }

  function arm() {
    clearTimeout(timer);
    timer = undefined;
    if (closed || pumping) return;
    const at = now();
    let wake = loaded ? Infinity : Math.max(at, reloadAt);
    // With every process slot taken, the exit of a running command starts the next one, so no timer waits for it.
    const free = running.size < TRIGGERS_RUNNING_PROCS_MAX;
    for (const [id, entry] of entries) wake = Math.min(wake, nextWakeOf(entry, free && !running.has(id)));
    if (wake === Infinity) return;
    timer = setTimeout(pump, Math.min(TRIGGER_WAKE_MAX_MS, Math.max(0, wake - at)));
    timer.unref();
  }

  function pump() {
    if (closed || !started) return;
    again = true;
    if (pumping) return;
    pumping = true;
    while (again && !closed) {
      again = false;
      const at = now();
      load(at);
      for (const entry of [...entries.values()]) {
        if (closed || stateOf(entry) === null) continue;
        try {
          visit(entry, at);
        } catch (error) {
          entry.holdUntil = at + TRIGGER_RETRY_MS;
          log(error);
        }
      }
    }
    pumping = false;
    arm();
  }

  // Ledger listeners call in from inside their own callbacks, so the work runs after they return, once per burst.
  function schedule() {
    if (queued || closed || !started) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      pump();
    });
  }

  return {
    start() {
      if (closed || started) return;
      started = true;
      pump();
    },
    notifyChanged,
    notifyTargetIdle(pmId: number) {
      let waiting = false;
      for (const entry of entries.values()) {
        if (!entry.blocked || entry.rule.pmId !== pmId) continue;
        entry.blocked = false;
        waiting = true;
      }
      if (waiting) schedule();
    },
    runningIds: () => new Set(running.keys()),
    async close() {
      closed = true;
      clearTimeout(timer);
      entries.clear();
      for (const slot of running.values()) slot.controller.abort();
      let deadline: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          Promise.all([...running.values()].map((slot) => slot.done)),
          new Promise((resolve) => { deadline = setTimeout(resolve, PROBE_EXIT_GRACE_MS + PROBE_SHUTDOWN_DRAIN_MS); }),
        ]);
      } finally {
        clearTimeout(deadline);
        running.clear();
      }
    },
  };
}
