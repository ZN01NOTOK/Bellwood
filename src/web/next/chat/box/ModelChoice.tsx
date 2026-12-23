import { memo, useMemo, useState } from "react";
import { splitModelEffort } from "../../../../shared/index.ts";
import type { AgentSetting, PersonaView, Pm } from "../../../../shared/index.ts";
import { TargetModelButton } from "../../../components/Composer.tsx";
import { ModelPicker } from "../../../components/ModelPicker.tsx";
import { sendForRead, useReadEnded } from "../../../data-view.ts";
import { useClient } from "../../../device-scope.tsx";
import { errorLine, errorText } from "../../../format.ts";
import { useModelCatalogs } from "../../../models.tsx";
import { personaQueryKey, usePersona } from "../../../pm-persona.ts";
import { useHubQueryClient } from "../../../query-client.ts";
import { workerPickLabels } from "../../../worker-pick.ts";

type Choice = AgentSetting & { readonly switchingTo: PersonaView["switchingToVendor"] };

const ofPm = (pm: Pm): Choice => ({ vendor: pm.vendor, model: pm.defaultModel, effort: pm.effort, switchingTo: null });
const ofPersona = ({ vendor, model, effort, switchingToVendor }: PersonaView): Choice => ({ vendor, model, effort, switchingTo: switchingToVendor });
const isSame = (a: Choice, b: Choice): boolean => a.vendor === b.vendor && a.model === b.model && a.effort === b.effort;

/** The model of a project manager and the picker that changes it. A change waits for the turn that runs. */
export const ModelChoice = memo(function ModelChoice({ pm, rev, busy, disabled, onManageProviders }: {
  pm: Pm;
  rev: number;
  busy: boolean;
  disabled: boolean;
  onManageProviders?: (() => void) | undefined;
}) {
  const client = useClient();
  const qc = useHubQueryClient();
  const [open, setOpen] = useState(false);
  const { load, set } = usePersona(pm.id, rev, open);
  const queryKey = useMemo(() => personaQueryKey(client.device, pm.id), [client.device, pm.id]);
  const [saved, setSaved] = useState<{ readonly rev: number; readonly choice: Choice } | null>(null);
  useReadEnded(qc, queryKey, () => setSaved(null));
  const catalogs = useModelCatalogs(open);

  // The project manager says what is in use, except for a switch that waits and for a save that it has not heard of yet.
  const read = load.phase === "ready" ? ofPersona(load.persona) : null;
  const fresh = saved?.rev === rev ? saved.choice : null;
  const inUse = ofPm(pm);
  const choice = read?.switchingTo ? read : fresh ?? (read && isSame(read, inUse) ? read : inUse);

  const catalog = catalogs.find(({ vendor }) => vendor === choice.vendor) ?? null;
  const [vendorName, ...rest] = workerPickLabels({ vendor: choice.vendor, model: choice.model, effort: choice.effort }, catalogs);
  const label = choice.model === null ? [vendorName, ...rest].join(" ") : rest.join(" ");
  const save = async (next: AgentSetting | null): Promise<void> => {
    if (next === null) return;
    try {
      await sendForRead(qc, { queryKey }, () => client.putPersona(pm.id, { vendor: next.vendor, model: next.model, effort: next.effort }), ({ persona }) => {
        set(persona);
        setSaved({ rev, choice: ofPersona(persona) });
      });
    } catch (reason) {
      throw new Error(errorLine(errorText(reason)), { cause: reason });
    }
  };
  return (
    <ModelPicker
      id={`${client.device ?? ""}:${pm.id}`}
      open={open}
      onOpenChange={setOpen}
      trigger={<TargetModelButton aria-label={`Model: ${[vendorName, ...rest].join(" ")}`} disabled={disabled}>{label}</TargetModelButton>}
      value={{ vendor: choice.vendor, ...splitModelEffort(choice.vendor, choice.model, choice.effort, catalog) }}
      catalogs={catalogs}
      switchingTo={choice.switchingTo}
      onSave={save}
      {...(busy ? { note: "Applies after this turn" } : {})}
      {...(onManageProviders ? { onManageProviders, onSignIn: onManageProviders } : {})}
    />
  );
});
