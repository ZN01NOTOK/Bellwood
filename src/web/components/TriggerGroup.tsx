import { ChevronDown, Plus, Trash2 } from "../ui/icons.ts";
import { BusyIcon } from "../ui/status-glyphs.tsx";
import { useId, useState } from "react";
import {
  MAX_TASK_BYTES,
  TRIGGERS_PER_PM_MAX,
  TRIGGER_EVERY_MAX_MINUTES,
  TRIGGER_EVERY_MIN_MINUTES,
  TRIGGER_NAME_MAX_CHARS,
  parseDailyTime,
  scheduledTimeText,
  triggerClockOf,
  triggerErrorForUi,
  utf8Bytes,
  type TriggerRecord,
} from "../../shared/index.ts";
import { useClient } from "../device-scope.tsx";
import { errorText, formatTriggerClock, nameError, newClientId, type ErrorLike } from "../format.ts";
import { useAliveRef } from "../pm-persona.ts";
import { useLeaveCheck } from "../leave-checks.ts";
import { MINUTE_TICK_MS } from "../limits.ts";
import { eventDetails, eventName, hasTriggerCheck } from "../trigger-display.ts";
import { Button } from "../ui/button.tsx";
import { Input, Textarea } from "../ui/input.tsx";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select.tsx";
import { Switch } from "../ui/switch.tsx";
import { cn } from "../lib/utils.ts";
import { useNow } from "../useNow.ts";
import { CollapsibleGroup, INFO_ROW, InfoAction, RowError, SettingsGroup, SettingsRow } from "./SettingsList.tsx";

const ENDED_TEXT = { completed: "Done", expired: "Expired", failed: "Stopped after failures", closed: "Closed with its graph or Worker" } as const;

function NextRun({ at }: { at: number }) {
  return `Next ${scheduledTimeText(at, useNow(MINUTE_TICK_MS))}`;
}

function TriggerState({ trigger }: { trigger: TriggerRecord }) {
  if (trigger.status !== "active") {
    const failed = trigger.status === "failed";
    return (
      <span className={cn(failed && "text-danger")} title={failed ? (triggerErrorForUi(trigger) ?? undefined) : undefined}>
        {ENDED_TEXT[trigger.status]}
      </span>
    );
  }
  if (!trigger.enabled) return <span>Paused</span>;
  if (trigger.event) return null;
  if (trigger.nextFireAt !== null) return <span><NextRun at={trigger.nextFireAt} /></span>;
  return <span>{trigger.once ? "Waiting for a result" : "Waiting for events"}</span>;
}

function TriggerItem({ trigger, disabled }: { trigger: TriggerRecord; disabled: boolean }) {
  const client = useClient();
  const commandId = useId();
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [showCommand, setShowCommand] = useState(false);
  const [error, setError] = useState<ErrorLike | null>(null);
  const run = async (call: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await call();
    } catch (err) {
      setError(hasTriggerCheck(trigger.event) ? "Couldn’t update trigger" : errorText(err));
    } finally {
      setBusy(false);
    }
  };
  const locked = busy || disabled;
  const clock = trigger.event ? null : triggerClockOf(trigger.command);
  const source = trigger.event ? eventName(trigger.event) : "Command";
  // The daemon refuses to resume these two: the link is gone, or the PM must set a new expiry first.
  const spent = trigger.status === "closed" || trigger.status === "expired";
  const details = clock === null && showCommand && (
    <pre id={commandId} className="type-code mb-2 max-h-40 overflow-auto rounded-sm bg-muted px-3 py-2 whitespace-pre-wrap text-foreground [overflow-wrap:anywhere]">
      {trigger.event ? eventDetails(trigger) : trigger.command}
    </pre>
  );
  return (
    <>
      <SettingsRow
        label={trigger.name}
        error={error}
        detail={
          <span className="flex flex-wrap items-center gap-x-3 tabular-nums">
            {clock === null ? (
              <button
                type="button"
                className="touch-target inline-flex items-center rounded-sm hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
                aria-label={`${source} of ${trigger.name}`}
                aria-expanded={showCommand}
                aria-controls={commandId}
                onClick={() => setShowCommand((open) => !open)}
              >
                {source}
                <ChevronDown className={cn("size-4 transition-transform motion-reduce:transition-none", showCommand && "rotate-180")} aria-hidden="true" />
              </button>
            ) : (
              <span>{formatTriggerClock(clock)}</span>
            )}
            <TriggerState trigger={trigger} />
            {trigger.status === "active" && trigger.lastStatus === "failed" && (
              <span className="text-danger" title={triggerErrorForUi(trigger) ?? undefined}>
                Last run failed
              </span>
            )}
          </span>
        }
      >
        {(id) =>
          confirming ? (
            <span className="info-actions">
              <InfoAction disabled={locked} onClick={() => setConfirming(false)}>
                Cancel
              </InfoAction>
              <InfoAction danger disabled={locked} onClick={() => void run(() => client.deleteTrigger(trigger.id))}>
                {busy && <BusyIcon className="size-4" aria-hidden="true" />}
                Delete
              </InfoAction>
            </span>
          ) : (
            <>
              <Switch
                id={id}
                aria-label={`${trigger.name} enabled`}
                aria-busy={busy}
                checked={trigger.enabled}
                disabled={locked || spent}
                onCheckedChange={(on) => void run(() => client.putTriggerEnabled(trigger.id, on))}
              />
              <Button variant="ghost" size="icon-xs" aria-label={`Delete ${trigger.name}`} disabled={locked} onClick={() => setConfirming(true)}>
                <Trash2 aria-hidden="true" />
              </Button>
            </>
          )
        }
      </SettingsRow>
      {trigger.event && details ? <div>{details}</div> : details}
    </>
  );
}

type Unit = "minutes" | "hours";

function intervalError(minutes: number): string | null {
  if (Number.isInteger(minutes) && minutes >= TRIGGER_EVERY_MIN_MINUTES && minutes <= TRIGGER_EVERY_MAX_MINUTES) return null;
  return `Use ${TRIGGER_EVERY_MIN_MINUTES} minutes to ${TRIGGER_EVERY_MAX_MINUTES / 60} hours`;
}

const DEFAULT_TIME = "09:00";
const DEFAULT_EVERY = "1";
const DEFAULT_UNIT: Unit = "hours";

function NewTriggerForm({ pmId, disabled, onClose }: { pmId: number; disabled: boolean; onClose: () => void }) {
  const client = useClient();
  const alive = useAliveRef();
  const [clientId] = useState(newClientId);
  const [name, setName] = useState("");
  const [kind, setKind] = useState<"daily" | "interval">("daily");
  const [time, setTime] = useState(DEFAULT_TIME);
  const [every, setEvery] = useState(DEFAULT_EVERY);
  const [unit, setUnit] = useState<Unit>(DEFAULT_UNIT);
  const [body, setBody] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ErrorLike | null>(null);

  // Both schedules count, since the one that is not shown keeps what was typed.
  useLeaveCheck("unsaved", name !== "" || body !== "" || kind !== "daily" || time !== DEFAULT_TIME || every !== DEFAULT_EVERY || unit !== DEFAULT_UNIT);

  const nameProblem = nameError(name, TRIGGER_NAME_MAX_CHARS) ?? (/[【】]/.test(name) ? "Name can't contain 【 or 】" : null);
  const minutes = /^[0-9]+$/.test(every.trim()) ? Number(every.trim()) * (unit === "hours" ? 60 : 1) : NaN;
  const freqEmpty = kind === "daily" ? time.trim() === "" : every.trim() === "";
  const freqProblem = freqEmpty
    ? null
    : kind === "daily"
      ? parseDailyTime(time.trim()) === null
        ? "Use HH:MM, like 09:00"
        : null
      : intervalError(minutes);
  const bodyProblem = utf8Bytes(body) > MAX_TASK_BYTES ? "Task is too long" : null;
  const canSave = !disabled && name.trim() !== "" && nameProblem === null && !freqEmpty && freqProblem === null && body.trim() !== "" && bodyProblem === null && !busy;

  const save = async () => {
    if (!canSave) return;
    setBusy(true);
    setError(null);
    try {
      await client.postAddTrigger(pmId, { name: name.trim(), body, ...(kind === "daily" ? { daily: time.trim() } : { everyMinutes: minutes }) }, clientId);
      if (alive.current) onClose();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <SettingsRow label="Name" error={nameProblem}>
        {(id) => <Input id={id} className="h-8 w-60 type-row" autoComplete="off" readOnly={busy} value={name} aria-invalid={nameProblem !== null} onChange={(e) => setName(e.target.value)} />}
      </SettingsRow>
      <SettingsRow label="Repeat" error={freqProblem}>
        {(id) => (
          <>
            <Select disabled={busy} value={kind} onValueChange={(next) => setKind(next as "daily" | "interval")}>
              <SelectTrigger id={id} aria-label="Repeat" variant="plain">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="daily">Daily at</SelectItem>
                <SelectItem value="interval">Every</SelectItem>
              </SelectContent>
            </Select>
            {kind === "daily" ? (
              <Input aria-label="Time" className="h-8 w-20 type-row tabular-nums" placeholder="09:00" readOnly={busy} value={time} aria-invalid={freqProblem !== null} onChange={(e) => setTime(e.target.value)} />
            ) : (
              <>
                <Input aria-label="Interval" inputMode="numeric" className="h-8 w-16 type-row tabular-nums" readOnly={busy} value={every} aria-invalid={freqProblem !== null} onChange={(e) => setEvery(e.target.value)} />
                <Select disabled={busy} value={unit} onValueChange={(next) => setUnit(next as Unit)}>
                  <SelectTrigger aria-label="Unit" variant="plain">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="minutes">minutes</SelectItem>
                    <SelectItem value="hours">hours</SelectItem>
                  </SelectContent>
                </Select>
              </>
            )}
          </>
        )}
      </SettingsRow>
      <div data-slot="settings-row">
        <Textarea
          aria-label="Task"
          readOnly={busy}
          placeholder="Task"
          rows={3}
          variant="bare"
          className="max-h-[40vh] min-h-20"
          value={body}
          aria-invalid={bodyProblem !== null}
          onChange={(e) => setBody(e.target.value)}
        />
        {bodyProblem && <RowError>{bodyProblem}</RowError>}
      </div>
      <div className="py-2">
        {error && <RowError error={error} />}
        <div className="flex items-center justify-end gap-2">
          <Button variant="ghost" size="sm" disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          <Button size="sm" disabled={!canSave} onClick={() => void save()}>
            {busy && <BusyIcon aria-hidden="true" />}
            Save
          </Button>
        </div>
      </div>
    </>
  );
}

export function TriggerGroup({ pmId, triggers, disabled = false }: { pmId: number; triggers: TriggerRecord[]; disabled?: boolean }) {
  const client = useClient();
  const [adding, setAdding] = useState(false);
  const open = triggers.filter((trigger) => trigger.status === "active");
  const ended = triggers.filter((trigger) => trigger.status !== "active").sort((a, b) => b.updatedAt - a.updatedAt);
  const full = open.length >= TRIGGERS_PER_PM_MAX;
  return (
    <SettingsGroup label="Triggers" className="trigger-list">
      {open.map((trigger) => (
        <TriggerItem key={trigger.id} trigger={trigger} disabled={disabled} />
      ))}
      {adding ? (
        <NewTriggerForm key={`${client.device}:${pmId}`} pmId={pmId} disabled={disabled} onClose={() => setAdding(false)} />
      ) : (
        <button
          type="button"
          disabled={disabled || full}
          className={cn(INFO_ROW, "h-8 type-row")}
          onClick={() => setAdding(true)}
        >
          <Plus className="info-chevron size-4" aria-hidden="true" />
          <span className="flex-1 text-foreground">New</span>
          {full && <span className="info-val type-meta tabular-nums">{`${TRIGGERS_PER_PM_MAX} max`}</span>}
        </button>
      )}
      {ended.length > 0 && (
        <CollapsibleGroup title="Ended" summary={ended.length}>
          {ended.map((trigger) => (
            <TriggerItem key={trigger.id} trigger={trigger} disabled={disabled} />
          ))}
        </CollapsibleGroup>
      )}
    </SettingsGroup>
  );
}
