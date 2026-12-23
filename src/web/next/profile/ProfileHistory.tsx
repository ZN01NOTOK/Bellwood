import { Fragment, useId, useLayoutEffect, useRef, useState } from "react";
import type * as React from "react";
import type { PersonaChange, PersonaView, Pm } from "../../../shared/index.ts";
import { formatClockTime } from "../../components/CompletedTab.tsx";
import { TargetSettingsRow } from "../../components/SettingsList.tsx";
import { infoPageTitle } from "../../info-rows.ts";
import { MINUTE_TICK_MS } from "../../limits.ts";
import { useModelCatalog } from "../../models.tsx";
import { formatChangeSummary } from "../../pm-persona.ts";
import { TargetButton } from "../../ui/button.tsx";
import { Empty } from "../../ui/empty.tsx";
import { TargetPanel } from "../../ui/panel.tsx";
import { TargetProse } from "../../ui/prose.tsx";
import { GroupTitle } from "../../ui/row.tsx";
import { Strip } from "../../ui/strip.tsx";
import { History } from "../../ui/target-icons.ts";
import { useNow } from "../../useNow.ts";
import { usePressGuard } from "../../use-press-guard.ts";
import { AS_WRITTEN, historyDays, useUndo } from "./history-model.ts";

interface UndoControl {
  readonly busy: boolean;
  readonly off: boolean;
  readonly button: React.RefObject<HTMLButtonElement | null>;
  readonly onFocusChange: (isFocused: boolean) => void;
  readonly onUndo: () => void;
}

/** Who changed the memory or the model of one project, by day, and the way back from the latest change. */
export function ProfileHistory({ pm, persona, readOnly, bodyRef, onPersona, onReload, onBack, onClose }: {
  pm: Pm;
  persona: PersonaView;
  readOnly: boolean;
  bodyRef: React.Ref<HTMLDivElement>;
  onPersona: (persona: PersonaView) => void;
  /** Reads the changes again. */
  onReload: () => void;
  onBack: () => void;
  onClose: () => void;
}) {
  const { tried, isPending, problem, undo, dismiss } = useUndo(pm.id, persona.changes, onPersona, onReload);
  const days = historyDays(persona.changes, useNow(MINUTE_TICK_MS));
  const latest = persona.revertableChangeId;
  const locked = readOnly || pm.archivedAt != null;

  const button = useRef<HTMLButtonElement>(null);
  // A button that goes away with the focus sends no blur, so this stays true.
  const holdsFocus = useRef(false);
  const shows = problem !== null;
  useLayoutEffect(() => {
    if (holdsFocus.current && document.activeElement === document.body) button.current?.focus({ preventScroll: true });
  }, [latest, shows]);

  return (
    <TargetPanel
      title={infoPageTitle("history")}
      mode={days.length === 0 ? "fill" : "scroll"}
      bodyRef={bodyRef}
      onBack={onBack}
      onClose={onClose}
      strip={problem !== null && (
        <Strip
          id={`undo:${tried}`}
          onDismiss={() => {
            holdsFocus.current = true;
            dismiss();
          }}
          {...(tried !== null && tried === latest && !locked ? {
            action: {
              label: "Try again",
              busy: isPending,
              onClick: () => {
                holdsFocus.current = true;
                undo(tried);
              },
            },
          } : {})}
        >
          {problem}
        </Strip>
      )}
    >
      {days.length === 0 ? <Empty icon={History}>No changes yet</Empty> : days.map(({ label, changes }, i) => (
        <div key={changes.at(-1)!.id} role="group" aria-label={label}>
          <GroupTitle name={label} flush={i === 0} />
          {changes.map((change) => (
            <HistoryChange
              key={change.id}
              change={change}
              undo={change.id === latest ? {
                busy: isPending && tried === change.id && !shows,
                off: locked || isPending,
                button,
                onFocusChange: (isFocused) => {
                  holdsFocus.current = isFocused;
                },
                onUndo: () => undo(change.id),
              } : null}
            />
          ))}
        </div>
      ))}
    </TargetPanel>
  );
}

/** One change. A change of the memory opens in place on what it said before and after. */
export function HistoryChange({ change, undo }: { change: PersonaChange; undo: UndoControl | null }) {
  const [open, setOpen] = useState(false);
  // The next Undo stands in the same place, where the second press of a double click would take the first one back.
  const press = usePressGuard(String(change.id))("undo", () => undo?.onUndo(), undo?.off === false);
  const { actor, summary } = formatChangeSummary(change, useModelCatalog(change.vendorAfter));
  const label = `${actor} ${summary}${change.reason ? `: ${change.reason}` : ""}`;
  const time = formatClockTime(change.createdAt);
  const opens = change.textBefore !== change.textAfter;
  return (
    <Fragment>
      <TargetSettingsRow
        label={label}
        value={time}
        control={undo && (
          <TargetButton
            ref={undo.button}
            size="small"
            busy={undo.busy}
            off={undo.off}
            onPointerDown={press.onPointerDown}
            onPointerUp={press.onPointerUp}
            onPointerCancel={press.onPointerCancel}
            onKeyDown={press.onKeyDown}
            onKeyUp={press.onKeyUp}
            onClick={press.onClick}
            onFocus={() => undo.onFocusChange(true)}
            onBlur={(event) => {
              undo.onFocusChange(false);
              press.onBlur?.(event);
            }}
          >
            Undo
          </TargetButton>
        )}
        {...(opens ? { expanded: open, onOpen: () => setOpen(!open) } : {})}
      />
      {opens && open && (
        <div className="pb-3">
          <HistoryText name="Before" text={change.textBefore} />
          <HistoryText name="After" text={change.textAfter} />
        </div>
      )}
    </Fragment>
  );
}

export function HistoryText({ name, text }: { name: "Before" | "After"; text: string }) {
  const title = useId();
  const isEmpty = text.trim() === "";
  return (
    <div role="group" aria-labelledby={title}>
      <div id={title}><GroupTitle name={name} flush={name === "Before"} {...(isEmpty ? { end: "Empty" } : {})} /></div>
      {!isEmpty && <div className="px-3"><TargetProse text={text} remarkPlugins={AS_WRITTEN} /></div>}
    </div>
  );
}
