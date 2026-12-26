import type { DeviceKey, DeviceStatus } from "./devices.ts";
import type { QuotaVendor } from "./selectors.ts";

// Invariant: rail data is derived only from the device list, the card counts, and quota usage; results are cached per input.

const EMPTY_RAIL_COMPUTERS: readonly RailComputer[] = [];
const railComputersCache = new WeakMap<readonly RailComputerInput[], WeakMap<ReadonlyMap<DeviceKey, number>, readonly RailComputer[]>>();
const quotaMeterCache = new WeakMap<readonly QuotaVendor[], QuotaMeter | null>();

export interface RailComputerInput {
  key: DeviceKey;
  name: string;
  platform: string;
  status: DeviceStatus;
}

export interface RailComputer extends RailComputerInput {
  /** Cards waiting for an answer on this computer. */
  badge: number;
}

export interface QuotaMeter {
  vendorName: string;
  windowShort: string;
  percent: number;
  warning: boolean;
  full: boolean;
}

/**
 * Postcondition: returns an empty array when computers is empty; otherwise one cell per computer in input order with
 * its count of waiting cards; returns the same array for the same inputs.
 */
export function railComputersOf(computers: readonly RailComputerInput[], cardCounts: ReadonlyMap<DeviceKey, number>): readonly RailComputer[] {
  if (computers.length === 0) return EMPTY_RAIL_COMPUTERS;

  let byCounts = railComputersCache.get(computers);
  const hit = byCounts?.get(cardCounts);
  if (hit !== undefined) return hit;

  const cells: readonly RailComputer[] = computers.map((computer) => ({ ...computer, badge: cardCounts.get(computer.key) ?? 0 }));

  if (!byCounts) {
    byCounts = new WeakMap();
    railComputersCache.set(computers, byCounts);
  }
  byCounts.set(cardCounts, cells);
  return cells;
}

/**
 * Postcondition: picks the window with the highest percent across vendors, keeping vendor order on ties, warns at 80% or
 * when the window warns, marks full at 100%, and returns null when no window reports usage; returns the same object for
 * the same quota array.
 */
export function quotaMeterOf(quota: readonly QuotaVendor[]): QuotaMeter | null {
  if (quotaMeterCache.has(quota)) return quotaMeterCache.get(quota)!;

  let best: QuotaMeter | null = null;
  for (const vendor of quota) {
    for (const win of vendor.windows) {
      const percent = Math.max(0, Math.min(100, Math.round(win.percent)));
      if (best === null || percent > best.percent) {
        const full = percent >= 100 || (vendor.exhausted && !vendor.windows.some((x) => x.percent >= 100));
        best = {
          vendorName: vendor.name,
          windowShort: win.short,
          percent,
          warning: win.warning || percent >= 80,
          full,
        };
      }
    }
  }

  quotaMeterCache.set(quota, best);
  return best;
}
