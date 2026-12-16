import { createTriggerRunner } from "../triggers/runner.ts";
import type { SqliteLedger } from "./index.ts";

/** Fires every clock trigger due at `now`, the way one wake of the daemon's runner does. */
export function fireDueTriggers(ledger: SqliteLedger, now: number): void {
  const runner = createTriggerRunner({ ...ledger.triggers, now: () => now, run: () => Promise.reject(new Error("clock triggers only")) });
  runner.start();
  void runner.close();
}
