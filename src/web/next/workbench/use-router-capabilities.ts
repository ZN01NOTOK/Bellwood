import { useMemo, useState } from "react";
import type { AgentVendor } from "../../../shared/index.ts";
import { capabilitySections, unitPatches, useCapabilitiesView, useCapabilityEditor } from "../../capabilities-model.ts";
import type { HubClient } from "../../client.ts";
import type { RouterHost } from "../../router-host.ts";

export interface CapabilitySwitch {
  readonly key: string;
  readonly name: string;
  /** Every part that can be set is on, or null when nothing here can be set. */
  readonly isOn: boolean | null;
  readonly value: string | undefined;
  readonly turn: (on: boolean) => void;
}

type Patches = ReturnType<typeof unitPatches>;

/** Every unit in one list. A name that two tools share says which tool it belongs to. */
function switchesOf(view: Parameters<typeof capabilitySections>[0], lead: AgentVendor | null, apply: (patches: Patches) => void): CapabilitySwitch[] {
  const all = capabilitySections(view, lead).flatMap((section) => section.units.map((unit) => ({ section, unit })));
  const seen = new Map<string, number>();
  for (const { unit } of all) seen.set(unit.label, (seen.get(unit.label) ?? 0) + 1);
  return all.map(({ section, unit }) => {
    const isOn = unit.controllable ? unit.enabled === unit.controllableTotal : null;
    return {
      key: `${section.id}/${unit.id}`,
      name: seen.get(unit.label)! > 1 ? `${section.label} ${unit.label}` : unit.label,
      isOn,
      value: isOn === null ? "Global only" : !isOn && unit.enabled > 0 ? `${unit.enabled}/${unit.controllableTotal}` : undefined,
      turn: (on) => apply(unitPatches(unit, on, view)),
    };
  });
}

/** What Router may use on the computer that it runs on, read while the menu is open. */
export function useRouterCapabilities(host: RouterHost, client: HubClient, isOpen: boolean) {
  const isReady = !host.resolving && host.ready;
  const { data: view, isPending, isFetching, refetch } = useCapabilitiesView({ kind: "router" }, isOpen && isReady, client);
  const { apply, error } = useCapabilityEditor({ kind: "router" }, client);
  const [isDismissed, setDismissed] = useState(false);
  const switches = useMemo(() => view && switchesOf(view, host.vendor, (patches) => {
    setDismissed(false);
    apply(patches);
  }), [view, host.vendor, apply]);
  const isAway = !host.resolving && !host.ready && host.status !== "connecting";
  const state = switches ? "shown" : isAway ? "away" : isReady && !isPending ? "failed" : "loading";
  return { switches, state, isFetching, retry: () => void refetch(), hasUnsaved: error !== null && !isDismissed, dismiss: () => setDismissed(true) } as const;
}
