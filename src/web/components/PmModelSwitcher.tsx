import { memo, useCallback, useEffect, useMemo, useState } from "react";
import { vendorLabel, type PersonaView, type Pm, type WorkerPick } from "../../shared/index.ts";
import { useReadEnded } from "../data-view.ts";
import { useClient } from "../device-scope.tsx";
import { personaQueryKey, useAgentEditor, useAliveRef, usePersona } from "../pm-persona.ts";
import { useHubQueryClient } from "../query-client.ts";
import { Button } from "../ui/button.tsx";
import { ChevronDown } from "../ui/icons.ts";
import { BusyIcon } from "../ui/status-glyphs.tsx";
import { Popover, PopoverTrigger } from "../ui/popover.tsx";
import { AgentRows } from "./AgentRows.tsx";
import { ComposerPopoverContent, composerFieldMenu } from "./ComposerPopoverParts.tsx";
import { RowError } from "./SettingsList.tsx";
import { AgentPickLabel, useWorkerPickLabels, workerPickFullLabel } from "./WorkerPickTag.tsx";

function personaFromPm(pm: Pm): PersonaView {
  return {
    pmId: pm.id,
    text: "",
    vendor: pm.vendor,
    model: pm.defaultModel,
    effort: pm.effort,
    switchingToVendor: null,
    changes: [],
    revertableChangeId: null,
  };
}

function PmModelEditorBody({
  pmId,
  persona,
  onUpdate,
  onSavingChange,
  onSaved,
  onManageProviders,
}: {
  pmId: Pm["id"];
  persona: PersonaView;
  onUpdate: (next: PersonaView) => void;
  onSavingChange: (saving: boolean) => void;
  onSaved: () => void;
  onManageProviders?: () => void;
}) {
  const aliveRef = useAliveRef();
  const agent = useAgentEditor(pmId, persona, onUpdate, aliveRef);
  useEffect(() => {
    onSavingChange(agent.saving);
    return () => onSavingChange(false);
  }, [agent.saving, onSavingChange]);

  const handleSave = async () => {
    if (await agent.save()) onSaved();
  };

  return (
    <div className="composer-model-editor composer-pm-model-editor grid grid-cols-1 p-4">
      <AgentRows
        value={agent.draft}
        onChange={agent.change}
        disabled={agent.saving}
        stacked
        menuClassName={composerFieldMenu(false)}
        switchingToVendor={persona.switchingToVendor}
        onCustomSubmit={() => void handleSave()}
        {...(onManageProviders !== undefined ? { onManageProviders } : {})}
      />
      {agent.error && <RowError error={agent.error} />}
      {(agent.canSave || agent.saving) && (
        <div className="composer-model-fields mt-4">
          <Button type="button" size="sm" className="col-start-2" disabled={!agent.canSave} aria-busy={agent.saving || undefined} onClick={() => void handleSave()}>
            {agent.saving && <BusyIcon aria-hidden="true" />}
            Save
          </Button>
        </div>
      )}
    </div>
  );
}

export const PmModelSwitcher = memo(function PmModelSwitcher({
  pm,
  rev,
  onManageProviders,
}: {
  pm: Pm;
  rev: number;
  onManageProviders?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [savedAt, setSavedAt] = useState<{ pmId: Pm["id"]; rev: number; persona: PersonaView } | null>(null);
  const { load, set } = usePersona(pm.id, rev, open);
  const client = useClient();
  const personaKey = useMemo(() => personaQueryKey(client.device, pm.id), [client.device, pm.id]);
  useReadEnded(useHubQueryClient(), personaKey, () => setSavedAt(null));
  const cachedPersona = load.phase === "ready" ? load.persona : null;
  const freshSaved = savedAt !== null && savedAt.pmId === pm.id && savedAt.rev === rev ? savedAt.persona : null;
  const switchingToVendor = cachedPersona?.switchingToVendor ?? freshSaved?.switchingToVendor ?? null;
  const fallbackPersona = useMemo(() => personaFromPm(pm), [pm]);
  const cachedMatchesPm =
    cachedPersona !== null &&
    cachedPersona.vendor === pm.vendor &&
    cachedPersona.model === pm.defaultModel &&
    cachedPersona.effort === pm.effort;
  // Keep in-flight vendor switches and just-saved responses visible until pm.updated echoes, without flashing stale cache over live pm updates.
  const activePersona =
    switchingToVendor !== null
      ? (cachedPersona ?? freshSaved ?? fallbackPersona)
      : freshSaved !== null
        ? freshSaved
        : cachedMatchesPm
          ? cachedPersona
          : fallbackPersona;

  const handleUpdate = useCallback(
    (next: PersonaView) => {
      set(next);
      setSavedAt({ pmId: pm.id, rev, persona: next });
    },
    [set, pm.id, rev],
  );
  const handleSaved = useCallback(() => setOpen(false), []);
  const handleOpenChange = useCallback(
    (next: boolean) => {
      if (!next && saving) return;
      setOpen(next);
    },
    [saving],
  );
  const handleManageProviders = useMemo(
    () =>
      onManageProviders === undefined
        ? undefined
        : () => {
            setOpen(false);
            onManageProviders();
          },
    [onManageProviders],
  );

  const pick = useMemo<WorkerPick>(
    () => ({ vendor: activePersona.vendor, model: activePersona.model, effort: activePersona.effort }),
    [activePersona.vendor, activePersona.model, activePersona.effort],
  );
  const labels = useWorkerPickLabels(pick);
  const fullLabel = workerPickFullLabel(labels, pick);
  const title = switchingToVendor !== null ? `Switching to ${vendorLabel(switchingToVendor)} after this turn` : fullLabel;

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-label={`Model: ${fullLabel}`}
          title={title}
          className="min-w-0 max-w-52 gap-1 px-2 font-normal"
        >
          <span key={fullLabel} className="model-feedback flex min-w-0"><AgentPickLabel labels={labels} pick={pick} title={null} /></span>
          {switchingToVendor !== null ? (
            <BusyIcon className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
          ) : (
            <ChevronDown className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
          )}
        </Button>
      </PopoverTrigger>
      <ComposerPopoverContent
        className="w-80"
        side="top"
        align="end"
        aria-label="Model"
        onInteractOutside={(e) => {
          if (saving) e.preventDefault();
        }}
        onEscapeKeyDown={(e) => {
          if (saving) e.preventDefault();
        }}
      >
        <PmModelEditorBody
          pmId={pm.id}
          persona={activePersona}
          onUpdate={handleUpdate}
          onSavingChange={setSaving}
          onSaved={handleSaved}
          {...(handleManageProviders !== undefined ? { onManageProviders: handleManageProviders } : {})}
        />
      </ComposerPopoverContent>
    </Popover>
  );
});
