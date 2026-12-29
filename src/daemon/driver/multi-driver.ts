import {
  DriverError,
  DriverSessionError,
  type AgentVendor,
  type ComposerCommand,
  type Driver,
  type DriverEventListener,
  type DriverSendInput,
  type DriverSendResult,
  type SessionId,
  type SessionStore,
  type Unsubscribe,
} from "../../shared/index.ts";

export { DriverSessionError } from "../../shared/index.ts";

export interface MultiVendorDriverOptions {
  store: SessionStore;
  drivers: Partial<Record<AgentVendor, Driver>>;
  onCallError?: (sessionId: SessionId, error: unknown) => void;
}

export function createMultiVendorDriver(options: MultiVendorDriverOptions): Driver {
  const { store, drivers, onCallError } = options;
  const registeredDrivers = (): Driver[] => [...new Set(Object.values(drivers).filter((d): d is Driver => d !== undefined))];

  const requireDriverForSession = (sessionId: SessionId): Driver => {
    const row = store.get(sessionId);
    if (!row) throw new DriverSessionError("session_not_found", sessionId);
    const driver = drivers[row.vendor as AgentVendor];
    if (!driver) throw new DriverError("spawn_failed", `vendor driver not configured for "${row.vendor}" (session ${sessionId})`);
    return driver;
  };

  return {
    async start(sessionId: SessionId, executionId?: string): Promise<void> {
      try {
        const driver = requireDriverForSession(sessionId);
        return executionId ? await driver.start(sessionId, executionId) : await driver.start(sessionId);
      } catch (error) {
        onCallError?.(sessionId, error);
        throw error;
      }
    },

    async send(sessionId: SessionId, input: DriverSendInput): Promise<DriverSendResult> {
      try {
        const driver = requireDriverForSession(sessionId);
        return await driver.send(sessionId, input);
      } catch (error) {
        onCallError?.(sessionId, error);
        throw error;
      }
    },

    async interrupt(sessionId: SessionId, options?: { dropBackground?: boolean }): Promise<void> {
      const row = store.get(sessionId);
      if (row) {
        const driver = drivers[row.vendor as AgentVendor];
        if (driver) await driver.interrupt(sessionId, options);
        return;
      }
      await Promise.all(registeredDrivers().map((d) => d.interrupt(sessionId, options).catch(() => {})));
    },

    async end(sessionId: SessionId, stale?: () => boolean): Promise<void> {
      const row = store.get(sessionId);
      if (stale?.()) return;
      if (!row && stale) throw new DriverSessionError("session_not_found", sessionId);
      if (row) {
        const driver = drivers[row.vendor as AgentVendor];
        if (driver) {
          if (stale) await driver.end(sessionId, stale);
          else await driver.end(sessionId);
          return;
        }
        store.update(sessionId, { status: "ended", pid: null });
        return;
      }
      await Promise.all(registeredDrivers().map((d) => d.end(sessionId).catch(() => {})));
    },

    isRunning(sessionId: SessionId): boolean {
      const row = store.get(sessionId);
      if (row) {
        const driver = drivers[row.vendor as AgentVendor];
        return driver?.isRunning?.(sessionId) ?? false;
      }
      return registeredDrivers().some((d) => d.isRunning?.(sessionId) === true);
    },

    isBusy(sessionId: SessionId): boolean {
      const row = store.get(sessionId);
      if (row) {
        const driver = drivers[row.vendor as AgentVendor];
        return driver?.isBusy?.(sessionId) ?? false;
      }
      return registeredDrivers().some((d) => d.isBusy?.(sessionId) === true);
    },

    markEnding(sessionId: SessionId): void {
      const row = store.get(sessionId);
      if (row) {
        drivers[row.vendor as AgentVendor]?.markEnding?.(sessionId);
        return;
      }
      for (const driver of registeredDrivers()) driver.markEnding?.(sessionId);
    },

    invalidateVendorAuth(vendor: AgentVendor): void {
      drivers[vendor]?.invalidateVendorAuth?.(vendor);
    },

    async acquireSessionExclusive(sessionId: SessionId): Promise<(() => void) | null> {
      const row = store.get(sessionId);
      if (!row) return null;
      const driver = drivers[row.vendor as AgentVendor];
      if (!driver?.acquireSessionExclusive) return () => {};
      return driver.acquireSessionExclusive(sessionId);
    },

    workerSessionClosed(sessionId, ended) {
      const row = store.get(sessionId);
      return !!row && drivers[row.vendor as AgentVendor]?.workerSessionClosed?.(sessionId, ended) === true;
    },

    isSessionExclusiveHeld(sessionId: SessionId): boolean {
      const row = store.get(sessionId);
      if (row) {
        return drivers[row.vendor as AgentVendor]?.isSessionExclusiveHeld?.(sessionId) ?? false;
      }
      return registeredDrivers().some((d) => d.isSessionExclusiveHeld?.(sessionId) === true);
    },

    async queryCommands(sessionId: SessionId): Promise<ComposerCommand[] | null> {
      const row = store.get(sessionId);
      if (!row) return null;
      const driver = drivers[row.vendor as AgentVendor];
      if (!driver) return null;
      return driver.queryCommands(sessionId);
    },

    async cleanupStale(): Promise<void> {
      for (const driver of registeredDrivers()) {
        await driver.cleanupStale();
      }
    },

    async shutdown(): Promise<void> {
      await Promise.all(registeredDrivers().map((d) => d.shutdown()));
    },

    onEvent(listener: DriverEventListener): Unsubscribe {
      const unsubs = registeredDrivers().map((d) => d.onEvent(listener));
      return () => {
        for (const off of unsubs) off();
      };
    },
  };
}
