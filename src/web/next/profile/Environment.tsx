import { useEffect, useRef, useState } from "react";
import type { MemoryEnvEntry, MemoryOwner } from "../../../shared/index.ts";
import { checkMemoryEnvKey, checkMemoryEnvEntries, memoryOwnerKey, parseMemoryOwnerKey } from "../../../shared/index.ts";
import { TargetSettingsRow } from "../../components/SettingsList.tsx";
import { sendForRead, useReadEnded } from "../../data-view.ts";
import { useClient } from "../../device-scope.tsx";
import { useHubQueryClient } from "../../query-client.ts";
import { TargetButton, TargetIconButton } from "../../ui/button.tsx";
import { Unread } from "../../ui/empty.tsx";
import { TargetField } from "../../ui/input.tsx";
import { TargetPanel } from "../../ui/panel.tsx";
import { Strip } from "../../ui/strip.tsx";
import { Eye, EyeOff } from "../../ui/target-icons.ts";
import { useRegisterUnsaved, useUnsavedGuard } from "../../unsaved-guard.tsx";
import { memoryEnvQueryKey } from "../../worker-roles-model.ts";
import type { PageProps } from "./editing.ts";
import { useAction } from "./editing.ts";

type Props = PageProps & { owner: MemoryOwner; onChange: () => void };
const blank = { key: "", value: "" };

function duplicate(entries: MemoryEnvEntry[], name: string, original?: string) {
  return entries.some(({ key }) => key !== original && key.toLowerCase() === name.toLowerCase());
}

export function Environment({ owner, onChange, readOnly, rev, ...panel }: Props) {
  const client = useClient();
  const qc = useHubQueryClient();
  const queryKey = memoryEnvQueryKey(client.device, owner);
  const [entries, setEntries] = useState<MemoryEnvEntry[]>();
  const [shown, show] = useState<string | null>(null);
  const [original, select] = useState<MemoryEnvEntry>();
  const [draft, edit] = useState(blank);
  const [attempt, retry] = useState(0);
  const [failed, fail] = useState(false);
  const action = useAction();
  const reset = () => { select(undefined); edit(blank); show(null); action.reset(); };
  const request = useRef<AbortController | null>(null);
  useReadEnded(qc, queryKey, () => { request.current?.abort(); setEntries(undefined); reset(); });
  const name = draft.key.trim();
  const dirty = draft.key !== (original ?? blank).key || draft.value !== (original ?? blank).value;
  useRegisterUnsaved(dirty);
  const { guard } = useUnsavedGuard();
  const back = () => dirty ? guard(panel.onBack) : panel.onBack();
  const keyError = !name ? null : duplicate(entries ?? [], name, original?.key) ? name + " is already there" : checkMemoryEnvKey(name);
  const identity = memoryOwnerKey(owner);
  useEffect(() => {
    const controller = new AbortController();
    request.current = controller;
    fail(false);
    void client.fetchMemoryEnv(parseMemoryOwnerKey(identity)!, controller.signal).then(
      (data) => { if (!controller.signal.aborted) setEntries(data.entries); },
      () => { if (!controller.signal.aborted) fail(true); },
    );
    return () => controller.abort();
  }, [client, identity, attempt, rev]);
  const locked = readOnly || action.busy;
  const save = (remove: boolean) => {
    if (locked) return;
    void action.run("Couldn’t update Environment. Reload and try again.", async () => {
      const latest = await sendForRead(qc, { queryKey }, () => client.fetchMemoryEnv(owner));
      if (!request.current || request.current.signal.aborted) return;
      setEntries(latest.entries);
      if (original && !latest.entries.some(({ key, value }) => key === original.key && value === original.value)) throw new Error();
      if (!remove && duplicate(latest.entries, name, original?.key)) return;
      const next = latest.entries.filter(({ key }) => key !== original?.key);
      if (!remove) next.push({ key: name, value: draft.value });
      const result = await sendForRead(qc, { queryKey }, () => client.putMemoryEnv(owner, { entries: next }));
      request.current?.abort();
      setEntries(result.entries);
      reset();
      onChange();
      retry(attempt + 1);
    }, true);
  };
  const valueError = name && !keyError && entries ? checkMemoryEnvEntries([...entries.filter(e => e.key !== original?.key), { key: name, value: draft.value }]) : null;
  const fields = (
    <div className="flex flex-col gap-2 p-3">
      <TargetField code aria-label="NAME" placeholder="NAME" disabled={locked} value={draft.key} error={keyError} onChange={e => edit({ ...draft, key: e.target.value })} />
      <TargetField code error={valueError} aria-label="Value" placeholder="Value" disabled={locked} type="password" autoComplete="new-password" value={draft.value} onChange={e => edit({ ...draft, value: e.target.value })} />
      <div className="flex flex-wrap justify-end gap-2">
        {original && <TargetButton off={locked} onClick={() => save(true)}>Remove</TargetButton>}
        {original && <TargetButton off={action.busy} onClick={reset}>Cancel</TargetButton>}
        <TargetButton off={locked || !name || !!keyError || !!valueError || !dirty} busy={action.busy} onClick={() => save(false)}>{original ? "Save" : "Add"}</TargetButton>
      </div>
    </div>
  );
  return (
    <TargetPanel bodyRef={panel.bodyRef} onClose={panel.onClose} onBack={owner.kind === "role" ? back : undefined} title="Environment"
      strip={action.error ? <Strip id="env" onDismiss={action.reset}>{action.error}</Strip> : failed && entries && <Strip id="env-read" action={{ label: "Try again", onClick: () => retry(attempt + 1) }}>Couldn’t load Environment</Strip>}>
      {!entries && <Unread failed={failed && "Couldn’t load Environment"} onRetry={() => retry(attempt + 1)} />}
      {entries?.map(entry => entry.key === original?.key ? <div key={entry.key}>{fields}</div> : (
        <TargetSettingsRow code key={entry.key} label={entry.key} value={shown === entry.key ? entry.value : "••••••••"} acts
          onOpen={locked || dirty || original ? undefined : () => { select(entry); edit(entry); show(null); }}
          control={<TargetIconButton quiet aria-label={shown === entry.key ? "Hide" : "Show"} onClick={() => show(shown === entry.key ? null : entry.key)}>{shown === entry.key ? <EyeOff /> : <Eye />}</TargetIconButton>} />
      ))}
      {entries && !original && (!readOnly || dirty) && fields}
      {original && entries && !entries.some(entry => entry.key === original.key) && fields}
    </TargetPanel>
  );
}
