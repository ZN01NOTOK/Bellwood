import { useTabState } from "../../tab-state.ts";
import { useState } from "react";
import type { TriggerRecord } from "../../../shared/index.ts";
import { MAX_TASK_BYTES, TRIGGERS_PER_PM_MAX, TRIGGER_EVERY_MAX_MINUTES, TRIGGER_EVERY_MIN_MINUTES, TRIGGER_NAME_MAX_CHARS, parseDailyTime, triggerClockOf, triggerErrorForUi, utf8Bytes } from "../../../shared/index.ts";
import { TargetSettingsRow } from "../../components/SettingsList.tsx";
import { useClient } from "../../device-scope.tsx";
import { formatTime, formatTriggerClock, nameError, newClientId } from "../../format.ts";
import { useAliveRef } from "../../pm-persona.ts";
import { eventName, eventRows, hasTriggerCheck } from "../../trigger-display.ts";
import { TargetButton, TargetIconButton } from "../../ui/button.tsx";
import { Confirm } from "../../ui/confirm.tsx";
import { Empty } from "../../ui/empty.tsx";
import { FormDialog, FormLine } from "../../ui/form-dialog.tsx";
import { TargetPanel } from "../../ui/panel.tsx";
import { TargetProse } from "../../ui/prose.tsx";
import { GroupTitle } from "../../ui/row.tsx";
import { TargetSelect } from "../../ui/select.tsx";
import { Strip } from "../../ui/strip.tsx";
import { TargetSwitch } from "../../ui/switch.tsx";
import { Plus } from "../../ui/target-icons.ts";
import { useRegisterUnsaved, useUnsavedGuard } from "../../unsaved-guard.tsx";
import type { PageProps } from "./editing.ts";
import { useAction } from "./editing.ts";
import { AS_WRITTEN } from "./history-model.ts";

function source(trigger: TriggerRecord) {
  if (trigger.event) return eventName(trigger.event);
  const clock = triggerClockOf(trigger.command);
  if (!clock) return "Command";
  if (clock.kind === "daily") return "Daily at " + clock.time;
  if (clock.kind === "every") {
    const minutes = clock.ms / 60000;
    return "Every " + (minutes % 60 ? minutes + " min" : minutes === 60 ? "hour" : minutes / 60 + " hours");
  }
  return formatTriggerClock(clock);
}

function summary(trigger: TriggerRecord) {
  if (trigger.lastStatus !== "failed" && trigger.status !== "failed") return source(trigger);
  return trigger.event ? `${eventName(trigger.event)} (failed)` : "Failed";
}

export function Triggers({ pmId, triggers, readOnly, onClose, bodyRef }: PageProps & { pmId: number; triggers: readonly TriggerRecord[] }) {
  const [adding, add] = useState(false);
  const [selected, open] = useTabState<number | null>("selected", null);
  const [removing, remove] = useState(false);
  const [intent, setIntent] = useState<{ seen: TriggerRecord; enabled: boolean }>();
  const client = useClient();
  const action = useAction();
  const detail = triggers.find(t => t.id === selected);
  const full = triggers.filter(t => t.status === "active").length >= TRIGGERS_PER_PM_MAX;
  const toggle = (seen: TriggerRecord, enabled: boolean) => {
    setIntent({ seen, enabled });
    void action.run(enabled ? "Couldn’t turn on trigger" : "Couldn’t turn off trigger", async () => {
      await client.putTriggerEnabled(seen, enabled);
    }, hasTriggerCheck(seen.event));
  };
  const retry = triggers.find(t => t.id === intent?.seen.id && t.revision === intent.seen.revision &&
    t.toggleVersion === intent.seen.toggleVersion && t.status !== "closed" && t.status !== "expired");
  const locked = readOnly || action.busy;
  const close = () => { remove(false); action.reset(); };
  if (detail) return (
    <TargetPanel title={detail.name} bodyRef={bodyRef} onClose={onClose} onBack={() => { close(); open(null); }}>
      <TargetSettingsRow label={detail.event ? "Event" : "Schedule"} value={source(detail)} />
      {eventRows(detail).map(({ label, value }) => (
        <TargetSettingsRow key={label} label={label} value={value} />
      ))}
      <TargetSettingsRow label="Status" value={detail.status === "active" && !detail.enabled ? "Paused" : detail.status} />
      {!detail.event && detail.nextFireAt !== null && <TargetSettingsRow label="Next run" value={formatTime(detail.nextFireAt)} />}
      {detail.lastFireAt !== null && <TargetSettingsRow label="Last run" value={formatTime(detail.lastFireAt)} />}
      <TargetSettingsRow label="Last result" value={detail.lastStatus ?? "No runs yet"} />
      <div className="px-3">
        {detail.lastError && <TargetProse text={triggerErrorForUi(detail) ?? ""} remarkPlugins={AS_WRITTEN} />}
        {!detail.event && !triggerClockOf(detail.command) && <><GroupTitle name="Command" /><TargetProse text={detail.command} remarkPlugins={AS_WRITTEN} /></>}
        {detail.body && <><GroupTitle name="Task" /><TargetProse text={detail.body} remarkPlugins={AS_WRITTEN} /></>}
        <TargetButton off={locked} onClick={() => remove(true)}>Delete</TargetButton>
      </div>
      <Confirm open={removing && !readOnly} id={String(detail.id)} verb="Delete" onClose={close} busy={action.busy} error={action.error}
        onConfirm={() => void action.run("Couldn’t delete trigger", async () => { await client.deleteTrigger(detail.id); close(); open(null); }, hasTriggerCheck(detail.event))}>
        Delete {detail.name}?
      </Confirm>
    </TargetPanel>
  );
  return (
    <TargetPanel title="Triggers" bodyRef={bodyRef} onClose={onClose}
      actions={<TargetIconButton aria-label="New trigger" disabled={locked || full} onClick={() => add(true)}><Plus /></TargetIconButton>}
      strip={action.error && <Strip id="toggle" onDismiss={action.reset}
        action={!locked && retry && intent && retry.enabled !== intent.enabled ? { label: "Try again", onClick: () => toggle(retry, intent.enabled) } : undefined}>{action.error}</Strip>}>
      {!triggers.length && <Empty>No triggers yet</Empty>}
      {triggers.map(t => (
        <TargetSettingsRow acts key={t.id} label={t.name} value={summary(t)}
          onOpen={() => { close(); open(t.id); }}
          control={<TargetSwitch aria-label={t.name} busy={action.busy && intent?.seen.id === t.id} disabled={locked || t.status === "closed" || t.status === "expired"}
            checked={t.enabled && t.status === "active"} onCheckedChange={enabled => toggle(t, enabled)} />} />
      ))}
      {adding && <NewTrigger key={`${client.device}:${pmId}`} pmId={pmId} locked={locked} onClose={() => add(false)} />}
    </TargetPanel>
  );
}

export function NewTrigger({ pmId, locked, onClose }: { pmId: number; locked: boolean; onClose: () => void }) {
  const client = useClient();
  const action = useAction();
  const { guard } = useUnsavedGuard();
  const alive = useAliveRef();
  const [clientId] = useState(newClientId);
  const [name, setName] = useState("");
  const [body, setBody] = useState("");
  const [unit, setUnit] = useState("daily");
  const [time, setTime] = useState("09:00");
  const [every, setEvery] = useState("1");
  const daily = unit === "daily";
  const minutes = /^\d+$/.test(every.trim()) ? Number(every) * (unit === "hours" ? 60 : 1) : NaN;
  const problem = nameError(name, TRIGGER_NAME_MAX_CHARS) ?? (/[【】]/.test(name) ? "Name can't contain 【 or 】" :
    utf8Bytes(body) > MAX_TASK_BYTES ? "Task is too long" :
    daily ? parseDailyTime(time.trim()) === null ? "Use HH:MM, like 09:00" : null :
    minutes >= TRIGGER_EVERY_MIN_MINUTES && minutes <= TRIGGER_EVERY_MAX_MINUTES ? null : "Use " + TRIGGER_EVERY_MIN_MINUTES + " minutes to " + TRIGGER_EVERY_MAX_MINUTES / 60 + " hours");
  useRegisterUnsaved(!!name || !!body || !daily || time !== "09:00" || every !== "1");
  const submit = () => void action.run("Couldn’t confirm trigger creation", async () => {
    await client.postAddTrigger(pmId, { name: name.trim(), body, ...(daily ? { daily: time.trim() } : { everyMinutes: minutes }) }, clientId);
    if (alive.current) onClose();
  });
  return (
    <FormDialog title="New trigger" open onClose={() => guard(onClose)} error={problem ?? action.error} busy={action.busy}
      ready={!locked && !!name.trim() && !!body.trim() && !problem} onSubmit={submit}
      chips={<TargetSelect label="Schedule" value={unit} onValueChange={setUnit}
        options={[{ label: "Daily", value: "daily" }, { label: "Hours", value: "hours" }, { label: "Minutes", value: "minutes" }]} />}>
      <FormLine label="Name" value={name} onChange={e => setName(e.target.value)} />
      <FormLine tall label="Task" value={body} onChange={e => setBody(e.target.value)} />
      <FormLine label={daily ? "Daily at" : "Every"} value={daily ? time : every} onChange={e => (daily ? setTime : setEvery)(e.target.value)} />
    </FormDialog>
  );
}
