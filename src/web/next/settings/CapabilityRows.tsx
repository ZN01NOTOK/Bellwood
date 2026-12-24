import type { CapabilityUnit } from "../../capabilities-model.ts";
import { useState } from "react";
import { vendorLabel } from "../../../shared/index.ts";
import type { CapabilitiesPatch, CapabilitiesView } from "../../../shared/index.ts";
import { rowPatches, unitPatches } from "../../capabilities-model.ts";
import { TargetSettingsRow } from "../../components/SettingsList.tsx";
import { TargetSwitch } from "../../ui/switch.tsx";

export function CapabilityRows({ unit, whole, view, searching, writable, apply }: {
  unit: CapabilityUnit; whole: CapabilityUnit; view: CapabilitiesView; searching: boolean; writable: boolean;
  apply: (patches: readonly CapabilitiesPatch[]) => void;
}) {
  const [expanded, setOpen] = useState(searching);
  const { enabled, controllableTotal: total, pluginKey, label } = whole;
  const pinned = (key: string) => writable && Object.hasOwn(view.inheritance?.layer.overrides ?? {}, key);
  const reset = (key: string) => apply([{ set: { [key]: null } }]);
  return (
    <>
      {!unit.single && <TargetSettingsRow label={label} expanded={expanded} onOpen={() => setOpen(!expanded)}
        value={!whole.controllable ? "Global only" : enabled && enabled < total ? enabled + "/" + total : undefined}
        inlineAction={pluginKey && pinned(pluginKey) ? { kind: "reset", label: "Reset " + label, onClick: () => reset(pluginKey) } : undefined}
        control={whole.controllable && <TargetSwitch aria-label={label} disabled={!writable} checked={enabled === total}
          onCheckedChange={on => apply(unitPatches(whole, on, view))} />} />}
      {(unit.single || expanded) && unit.rows.map(row => (
        <TargetSettingsRow key={row.key} label={row.name} value={row.controllable ? (unit.single ? whole.audience : row.audience)?.map(vendorLabel).join(", ") : "Global only"}
          inlineAction={pinned(row.key) ? { kind: "reset", label: "Reset " + row.name, onClick: () => reset(row.key) } : undefined}
          control={row.controllable && <TargetSwitch aria-label={row.name} title={row.description ?? row.key} checked={row.enabled}
            disabled={!writable} onCheckedChange={on => apply(rowPatches(whole, row, on, view))} />} />
      ))}
    </>
  );
}
