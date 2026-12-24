import type { CapabilityUnit } from "../../capabilities-model.ts";
import { useState } from "react";
import type { CapabilitiesPatch, CapabilitiesView } from "../../../shared/index.ts";
import { rowPatches, unitPatches } from "../../capabilities-model.ts";
import { TargetSettingsRow } from "../../components/SettingsList.tsx";
import { TargetSwitch } from "../../ui/switch.tsx";

export function CapabilityRows({ unit, whole, view, searching, writable, apply }: {
  unit: CapabilityUnit; whole: CapabilityUnit; view: CapabilitiesView; searching: boolean; writable: boolean;
  apply: (patches: readonly CapabilitiesPatch[]) => void;
}) {
  const [open, setOpen] = useState(searching);
  const expanded = open;
  const { enabled, controllableTotal: total, pluginKey, label } = whole;
  const reset = (key: string | null, name: string) => writable && key && Object.hasOwn(view.inheritance?.layer.overrides ?? {}, key)
    ? { kind: "reset" as const, label: "Reset " + name, onClick: () => apply([{ set: { [key]: null } }]) }
     : undefined;
  return (
    <>
      {!unit.single && <TargetSettingsRow label={label} expanded={expanded} onOpen={() => setOpen(!open)}
        value={!whole.controllable ? "Global only" : enabled && enabled < total ? enabled + "/" + total : undefined}
        inlineAction={reset(pluginKey, label)}
        control={whole.controllable && <TargetSwitch aria-label={label} disabled={!writable} checked={enabled === total}
          onCheckedChange={on => apply(unitPatches(whole, on, view))} />} />}
      {(unit.single || expanded) && unit.rows.map(row => (
        <TargetSettingsRow key={row.key} label={row.name} value={row.controllable ? undefined : "Global only"}
          inlineAction={reset(row.key, row.name)}
          control={row.controllable && <TargetSwitch aria-label={row.name} title={row.description ?? row.key} checked={row.enabled}
            disabled={!writable} onCheckedChange={on => apply(rowPatches(whole, row, on, view))} />} />
      ))}
    </>
  );
}
