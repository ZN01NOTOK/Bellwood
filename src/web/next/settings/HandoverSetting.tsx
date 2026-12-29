import { HANDOVER_SETTING_VENDOR } from "../../../shared/vendors.ts";
import { useLayoutEffect, useRef, useState } from "react";
import { TargetSettingsRow } from "../../components/SettingsList.tsx";
import { formatThreshold, parseThreshold } from "../../handover-threshold.ts";
import type { ProvidersSettingModel } from "../../settings-model.ts";
import { TargetButton } from "../../ui/button.tsx";
import { TargetField } from "../../ui/input.tsx";

const label = `Hand off ${HANDOVER_SETTING_VENDOR.name} at`;

export function HandoverSetting({ tokens, off, client }: {
  tokens: number;
  off: boolean;
  client: ProvidersSettingModel["targetClient"];
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const field = useRef<HTMLInputElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const restore = useRef(false);
  const editing = draft !== null;
  useLayoutEffect(() => {
    if (editing) field.current?.select();
    else if (restore.current) button.current?.focus();
    restore.current = false;
  }, [editing]);

  const finish = () => {
    restore.current = !!field.current?.closest('[role="group"]')?.contains(document.activeElement);
    setError(null);
    setDraft(null);
  };
  const value = formatThreshold(tokens);
  if (draft === null) return <TargetSettingsRow ref={button} label={label} value={value} acts onOpen={() => setDraft(value)} />;
  const submit = async () => {
    if (busy || off) return;
    const next = parseThreshold(draft);
    if (next === null) return setError("Use 256k to 800k");
    setBusy(true);
    setError(null);
    try {
      await client.putHandoverThreshold(next);
      finish();
    } catch {
      setError("Couldn’t save. Try again.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <TargetSettingsRow label={label} swap={{
      field: <TargetField ref={field} aria-label={label} value={draft} readOnly={busy} error={error}
        onChange={event => { setDraft(event.target.value); setError(null); }}
        onKeyDown={event => { if (event.key === "Enter" && !event.nativeEvent.isComposing) void submit(); }} />,
      buttons: <>
        <TargetButton off={busy} onClick={finish}>Cancel</TargetButton>
        <TargetButton kind="main" busy={busy} off={off} onClick={() => void submit()}>Save</TargetButton>
      </>,
      onEscape: () => { if (!busy) finish(); },
    }} />
  );
}
