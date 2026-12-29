import { LRUCache } from "lru-cache";
import { HUB_SEARCH_DIAGNOSTIC_MS, HUB_SEARCH_INDEX_IDLE_MS, HUB_SEARCH_MAX_WINDOWS, HUB_SEARCH_PROJECTS } from "../../shared/limits.ts";
import type { Db, Execution, SqlValue } from "../store/db.ts";
import { environment, statementAccess, type Compiler } from "../store/statement-access.ts";
import { locate, messageFloor, priorRow, type Prior } from "./search-owner.ts";
import { emptyGraphEvidence } from "./task-groups.ts";

type Stamp = { serial: number; hash?: string; indirect: boolean; located: boolean };
type Stamps = Map<string, Stamp>;
type Cause = { reason: "invalidated" | "timeout" | "boundary" } | { reason: "dependency"; key: string; hash?: string; indirect: boolean; located: boolean };
type Project = { windows: LRUCache<number, Stamps>; stamps: Stamps };
export interface Proof {
  epoch: symbol;
  since: number;
  owner: number;
  ceiling: number;
  messages: Stamps;
  reads: Set<string>;
}

export const AUDIT_INSERT = "INSERT INTO hub_calls (session_id, command, args, ok, error_code, result, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)";

const monitors = new WeakMap<Db, ReturnType<typeof monitor>>();

function monitor(db: Db) {
  const epoch = Symbol();
  let serial = 0, all = 0, users = 0;
  const invalidate = () => { all = ++serial; };
  const shared: Stamps = new Map();
  const projects = new LRUCache<number, Project>({ max: HUB_SEARCH_PROJECTS, dispose: invalidate });
  let compiler: Compiler | undefined;
  let collecting: Proof | undefined;
  let prior: Prior | undefined;
  let detach: (() => void) | undefined;
  let idle: NodeJS.Timeout | undefined;
  let closed = false;
  let inspecting = false;
  let baseline = environment(db);
  let build = baseline.precise ? statementAccess(db) : undefined;
  let total = 0;
  let cause: Cause = { reason: "boundary" };
  const counts = () => db.get<{ total: number; changed: number }>("SELECT total_changes() total, changes() changed")!;

  function after(event: Execution) {
    if (inspecting) return;
    if (event.method === "exec") return invalidate();
    const access = compiler?.compile(event.sql);
    if (access && collecting) for (const read of access.reads) collecting.reads.add(read);
    if (access && !access.writes.length) return;
    const { total: now, changed } = counts();
    const delta = now - total;
    total = now;
    if (!delta) return;
    if (!compiler || !access) {
      // In coarse mode the search's own audit is safe only if it cannot dispatch any triggers.
      if (event.sql === AUDIT_INSERT && event.method === "run" && delta === 1 && changed === 1 &&
        !db.get(`SELECT 1 FROM sqlite_schema WHERE type='trigger' AND tbl_name='hub_calls'
          UNION ALL SELECT 1 FROM sqlite_temp_schema WHERE type='trigger' AND tbl_name='hub_calls'`)) return;
      return invalidate();
    }
    const rows = locate(db, compiler, event, access, changed, prior);
    const targets = new Set<Stamps>();
    for (const row of rows ?? []) {
      const project = projects.peek(row.owner);
      if (!project) continue;
      if (row.table !== "messages") targets.add(project.stamps);
      else {
        const floor = messageFloor(db, row, access, prior);
        for (const [ceiling, stamps] of project.windows) if (ceiling >= floor) targets.add(stamps);
      }
    }
    const sequence = ++serial;
    for (const { table, column, via } of access.writes) {
      const indirect = via !== null;
      if (indirect && table === "graph_worker_evidence" && rows?.[0]?.table === "task_graph_steps" &&
          !access.writes.some(w => w.via !== null && w.table === "task_graph_steps") && emptyGraphEvidence(db, rows[0].id, via)) continue;
      const key = table + "." + column;
      const stamp = { serial: sequence, hash: access.hash, indirect, located: !indirect && !!rows };
      if (indirect || !rows) shared.set(key, stamp);
      else for (const target of targets) target.set(key, stamp);
    }
  }

  function* prepare() {
    while (!closed && !detach) {
      try {
        const next = build?.next();
        if (next && !next.done) { yield; continue; }
        compiler = next?.value;
      } catch { compiler = undefined; }
      build = undefined;
      total = counts().total;
      detach = db.observe?.({ after, invalidate });
      if (!detach) throw new Error("Missing ledger observer");
    }
  }

  function proof(owner: number, ceiling: number): Proof {
    let project = projects.get(owner);
    if (!project) {
      project = { windows: new LRUCache({ max: HUB_SEARCH_MAX_WINDOWS }), stamps: new Map() };
      projects.set(owner, project);
    }
    let messages = project.windows.get(ceiling);
    if (!messages) project.windows.set(ceiling, messages = new Map());
    return { epoch, owner, ceiling, messages, since: serial, reads: new Set() };
  }

  function valid(p: Proof) {
    const project = projects.peek(p.owner);
    if (closed || p.epoch !== epoch || project?.windows.peek(p.ceiling) !== p.messages || all > p.since) {
      cause = { reason: "invalidated" };
      return false;
    }
    for (const key of p.reads) {
      for (const map of [shared, project.stamps, p.messages]) {
        const stamp = map.get(key);
        if (stamp && stamp.serial > p.since) {
          cause = { reason: "dependency", key, hash: stamp.hash, indirect: stamp.indirect, located: stamp.located };
          return false;
        }
      }
    }
    return true;
  }

  function close() {
    if (closed) return;
    closed = true;
    clearTimeout(idle);
    monitors.delete(db);
    detach?.();
    build?.return(undefined as never);
    compiler?.close();
  }

  function check() {
    if (closed) return false;
    inspecting = true;
    try {
      const state = environment(db);
      if (state.schema !== baseline.schema) { close(); return false; }
      if (state.data !== baseline.data) invalidate();
      baseline = state;
      return true;
    } finally { inspecting = false; }
  }

  return {
    prepare, proof, valid, check, close,
    update<T>(table: Prior["table"], id: number, sql: string, params: SqlValue[]) {
      try { prior = priorRow(db, table, id); } catch { invalidate(); }
      try { return db.get<T>(sql, ...params); } finally { prior = undefined; }
    },
    acquire() { clearTimeout(idle); users++; },
    release() { if (!--users && !closed) idle = setTimeout(close, HUB_SEARCH_INDEX_IDLE_MS).unref(); },
    reason: () => cause,
    read<T>(p: Proof, fn: () => T) {
      collecting = p;
      try { return fn(); } finally { collecting = undefined; }
    },
  };
}

export function linkedUpdate<T>(db: Db, table: Prior["table"], id: number, sql: string, ...params: SqlValue[]) {
  const watch = monitors.get(db);
  if (!watch || !db.inTransaction) return db.get<T>(sql, ...params);
  return watch.update<T>(table, id, sql, params);
}

export function observeSearch(db: Db) {
  let watch = monitors.get(db);
  if (!watch?.check()) monitors.set(db, watch = monitor(db));
  watch.acquire();
  return watch;
}

export function stopSearch(db: Db) {
  monitors.get(db)?.close();
}

export function restartScan(db: Db, proof: Proof, ceiling: number) {
  const fresh = monitors.get(db)?.proof(proof.owner, ceiling);
  if (fresh?.epoch === proof.epoch) Object.assign(proof, fresh);
}

export function reuse(db: Db, proof: Proof | undefined, base: Proof | undefined) {
  if (!proof || !base || proof.owner !== base.owner || proof.ceiling < base.ceiling || !monitors.get(db)?.valid(base)) return false;
  // An append can discover a column last written before the larger window existed.
  if (proof.messages !== base.messages) {
    for (const [key, stamp] of base.messages) {
      if ((proof.messages.get(key)?.serial ?? 0) < stamp.serial) proof.messages.set(key, stamp);
    }
  }
  proof.since = Math.min(proof.since, base.since);
  for (const read of base.reads) proof.reads.add(read);
  return true;
}

const reports = new Map<Cause["reason"], { time: number; skipped: number }>();
export function searchConflict(cause: Cause, query: string, continuation: boolean, attempt: number, batches: number, ms: number) {
  const now = Date.now();
  const { reason } = cause;
  const last = reports.get(reason);
  if (last && now - last.time < HUB_SEARCH_DIAGNOSTIC_MS) { last.skipped++; return; }
  reports.set(reason, { time: now, skipped: 0 });
  console.warn("Search conflict", { ...cause, query, continuation, attempt, batches, ms: Math.round(ms), skipped: last?.skipped ?? 0 });
}
