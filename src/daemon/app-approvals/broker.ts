// Invariant: the broker holds the only in-memory waits; ledger rows are the source of truth for decisions, so a
// decision recorded by the ledger always resolves every wait attached to that row, and no wait outlives its row.
import {
  APP_APPROVAL_NATIVE_WAITS_PER_WORKER_MAX, APP_APPROVAL_WAIT_MAX_MS, type AppApprovalAnswer, type AppApprovalGate,
  type AppApprovalGrant, type AppApprovalId, type AppApprovalRequest, type WorkerId,
} from "../../shared/index.ts";
import type { AppApprovalStore, AppApprovalsDeps, GrantCompletion, GrantRecipients } from "../ledger/app-approvals.ts";

export interface AppApprovalBrokerOptions {
  valid?: (input: AppApprovalRequest) => boolean;
  onSettled?: (sessionId: number) => void;
  store: AppApprovalStore;
  onRowChanged: (listener: NonNullable<AppApprovalsDeps["onRowChanged"]>) => () => void;
  workerIdOf?: (request: AppApprovalRequest) => WorkerId | null;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => { cancel(): void };
  log?: (line: string) => void;
}

export interface AppApprovalBroker extends AppApprovalGate {
  /** Postcondition: resolves every open wait with "cancel", cancels timers, and unsubscribes; later requests resolve "decline". */
  close(): void;
  recipients(id: AppApprovalId): GrantRecipients;
  delivering(id: AppApprovalId): boolean;
  busy(workerId: WorkerId): boolean;
}

type Wait = (answer: AppApprovalAnswer, report?: GrantCompletion) => void;

interface RowWaits {
  timer: { cancel(): void };
  requests: Map<Wait, AppApprovalRequest>;
}

export function createAppApprovalBroker(options: AppApprovalBrokerOptions): AppApprovalBroker {
  const { store, now = Date.now, workerIdOf = ({ sessionId }) => sessionId, log } = options;
  const setTimer = options.setTimer ?? ((fn, ms) => {
    const timer = setTimeout(fn, ms);
    timer.unref();
    return { cancel: () => clearTimeout(timer) };
  });
  const rows = new Map<AppApprovalId, RowWaits>();
  // Cached replies own native waits but never participate in the original card's receipt.
  const cached = new Map<AppApprovalId, RowWaits["requests"]>();
  const counts = new Map<WorkerId, number>();
  let closed = false;

  function finishRow(id: AppApprovalId, answer: AppApprovalAnswer) {
    const row = rows.get(id);
    if (row === undefined) return;
    rows.delete(id);
    row.timer.cancel();
    for (const finish of row.requests.keys()) finish(answer);
  }

  const unsubscribe = options.onRowChanged((id, recipients = "waiting", complete) => {
    if (closed) return;
    const row = rows.get(id);
    const replies = cached.get(id);
    const status = (row || replies) && store.getById(id)?.status;
    if (replies && status !== "allowed") {
      for (const finish of replies.keys()) finish("cancel");
    }
    if (!row) return complete?.("declined");
    if (status === "pending") return;
    const allow = recipients === "waiting" && status === "allowed";
    if (!allow || !complete || !row.requests.size) {
      finishRow(id, allow ? "accept" : "decline");
      complete?.("declined");
      return;
    }
    row.timer.cancel();
    row.timer = setTimer(() => finishRow(id, "cancel"), APP_APPROVAL_WAIT_MAX_MS);
    let failure: "declined" | "unknown" = "declined";
    let settled = false;
    const report: GrantCompletion = outcome => {
      if (!row.requests.size) {
        rows.delete(id);
        row.timer.cancel();
      }
      if (closed || settled) return;
      if (outcome === "unknown") failure = "unknown";
      // A single confirmed grant covers the card, but every native request still owns its slot until completion.
      if (outcome !== "written" && row.requests.size) return;
      settled = true;
      try {
        complete(outcome === "written" ? outcome : failure);
      } catch (error) {
        log?.(`App approval receipt failed: ${String(error)}`);
      }
    };
    for (const finish of row.requests.keys()) finish("accept", report);
  });

  function arm(id: AppApprovalId, expiresAt: number): { cancel(): void } {
    return setTimer(() => {
      if (closed) return;
      try {
        const at = now();
        if (at < expiresAt) {
          const row = rows.get(id);
          if (row !== undefined) row.timer = arm(id, expiresAt);
          return;
        }
        store.expireDue(at);
      } catch (error) {
        log?.(`App approval expiry failed: ${String(error)}`);
      } finally {
        if (now() >= expiresAt) finishRow(id, "decline");
      }
    }, Math.max(0, expiresAt - now()));
  }

  async function request(input: AppApprovalRequest, signal: AbortSignal): Promise<AppApprovalAnswer | AppApprovalGrant> {
    if (closed) return "decline";
    let release: (() => void) | undefined;
    let waiting = false;
    try {
      if (options.valid?.(input) === false) return "decline";
      if (signal.aborted) return "cancel";
      const workerId = workerIdOf(input);
      if (workerId === null) return "decline";
      const count = counts.get(workerId) ?? 0;
      if (count >= APP_APPROVAL_NATIVE_WAITS_PER_WORKER_MAX) return "decline";
      counts.set(workerId, count + 1);
      release = () => {
        const remaining = (counts.get(workerId) ?? 1) - 1;
        if (remaining === 0) {
          counts.delete(workerId);
          if (!closed && input.executionId) options.onSettled?.(input.sessionId);
        }
        else counts.set(workerId, remaining);
      };
      const lookup = store.openOrAttach(input);
      if (lookup.kind !== "pending" && lookup.kind !== "allowed") return "decline";
      if (lookup.kind === "allowed" && !input.executionId) return "accept";
      const id = lookup.approvalId;
      let requests: RowWaits["requests"];
      if (lookup.kind === "allowed") {
        requests = cached.get(id) ?? new Map();
        cached.set(id, requests);
      } else {
        const row = rows.get(id) ?? { timer: arm(id, lookup.expiresAt), requests: new Map() };
        rows.set(id, row);
        requests = row.requests;
      }
      waiting = true;
      return new Promise<AppApprovalAnswer | AppApprovalGrant>((resolve) => {
        let grant: AppApprovalGrant | undefined;
        const abort = () => finish("cancel");
        const releaseWait = () => {
          if (!requests.delete(finish)) return false;
          if (lookup.kind === "allowed" && !requests.size) cached.delete(id);
          signal.removeEventListener("abort", abort);
          release?.();
          return true;
        };
        const finish: Wait = (answer, report) => {
          if (grant) return grant.complete("unknown");
          if (answer === "accept") {
            try {
              if (options.valid?.(input) === false || signal.aborted) answer = "decline";
            } catch (error) {
              log?.(`App approval delivery failed: ${String(error)}`);
              answer = "decline";
            }
          }
          if (answer === "accept" && (report || lookup.kind === "allowed")) {
            const controller = new AbortController();
            grant = {
              signal: controller.signal,
              complete(outcome) {
                if (!releaseWait()) return;
                controller.abort();
                report?.(outcome);
              },
            };
            resolve(grant);
            return;
          }
          if (!releaseWait()) return;
          resolve(answer);
          report?.("declined");
        };
        requests.set(finish, input);
        signal.addEventListener("abort", abort, { once: true });
        if (signal.aborted || closed) finish("cancel");
        else if (lookup.kind === "allowed") finish("accept");
      });
    } catch (error) {
      log?.(`App approval request failed: ${String(error)}`);
      return "decline";
    } finally {
      if (!waiting) release?.();
    }
  }

  return {
    request,
    busy: id => closed || counts.has(id),
    delivering: id => !!rows.get(id)?.requests.size,
    recipients(id) {
      const requests = rows.get(id)?.requests;
      if (!requests?.size) return "none";
      for (const input of requests.values()) if (!input.executionId || options.valid?.(input) !== false) return "waiting";
      return "ineligible";
    },
    processEnded(sessionId, processKey) {
      if (closed) return;
      try {
        store.endProcess(sessionId, processKey, "process_exit");
      } catch (error) {
        log?.(`App approval process cleanup failed: ${String(error)}`);
      }
      for (const [id, row] of rows) {
        const first = row.requests.values().next().value;
        if (first?.sessionId === sessionId && first.processKey === processKey) finishRow(id, "cancel");
      }
      for (const requests of cached.values()) {
        for (const [finish, input] of requests) {
          if (input.sessionId === sessionId && input.processKey === processKey) finish("cancel");
        }
      }
    },
    close() {
      if (closed) return;
      closed = true;
      unsubscribe();
      for (const id of rows.keys()) finishRow(id, "cancel");
      for (const requests of cached.values()) for (const finish of requests.keys()) finish("cancel");
    },
  };
}
