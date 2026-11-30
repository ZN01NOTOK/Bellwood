import { LOG_PREFIX } from "../../shared/names.ts";

export function notifyLedgerListeners<T>(listeners: Set<(value: T) => void>, value: T) {
  for (const listener of [...listeners]) {
    try {
      listener(value);
    } catch (error) {
      console.error(`${LOG_PREFIX} ledger listener:`, error);
    }
  }
}
