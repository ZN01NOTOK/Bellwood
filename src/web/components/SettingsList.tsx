import { ArrowLeft, ChevronDown } from "../ui/icons.ts";
import { FileText as TargetFileText, Check as TargetCheck, ChevronDown as TargetChevronDown, ChevronRight as TargetChevronRight, ChevronUp as TargetChevronUp, Copy as TargetCopy, RefreshCw as TargetReset } from "../ui/target-icons.ts";
import { useEffect, useId, useLayoutEffect, useRef, useState, type ComponentProps, type ReactNode, type RefObject } from "react";
import { errorLine, errorTitle, type ErrorLike } from "../format.ts";
import { cn } from "../lib/utils.ts";
import { COPIED_RESET_MS } from "../limits.ts";
import { Button, TargetButton, TargetIconButton } from "../ui/button.tsx";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "../ui/collapsible.tsx";
import { Loader as TargetLoader } from "../ui/loader.tsx";
import { TruncatedText } from "../ui/truncated-text.tsx";
import { usePressGuard } from "../use-press-guard.ts";

export const INFO_ROW = "info-row min-h-8 pointer-coarse:min-h-11";

export const SETTINGS_CLOSE = "settings-close";

function showOverflowTitle({ currentTarget }: React.MouseEvent<HTMLElement>) {
  if (currentTarget.scrollWidth > currentTarget.clientWidth) currentTarget.title = currentTarget.textContent ?? "";
  else currentTarget.removeAttribute("title");
}

export function SettingsPageHeader({
  title, meta, back, close, children,
}: {
  title: string;
  meta?: ReactNode;
  back?: { label: string; onClick: () => void } | null;
  close: ReactNode;
  children?: ReactNode;
}) {
  return (
    <header data-window-drag className="settings-topbar">
      <div className="settings-topbar-lead">
        {back && (
          <Button type="button" data-no-drag variant="ghost" size="icon" className="-ml-2 shrink-0" aria-label={back.label} onClick={back.onClick}>
            <ArrowLeft strokeWidth={1.75} aria-hidden="true" />
          </Button>
        )}
        <div className="flex min-w-0 flex-1 items-baseline gap-3">
          <h2
            className="type-page-title min-w-0 truncate text-foreground"
            onMouseEnter={showOverflowTitle}
          >
            {title}
          </h2>
          {meta}
        </div>
        {children}
      </div>
      {close}
    </header>
  );
}

export function SettingsGroup({
  title,
  titleIcon,
  badge,
  label,
  action,
  bare = false,
  className,
  children,
}: {
  title?: string;
  titleIcon?: ReactNode;
  /** Sits right after the title, such as a count of items that wait on the user. */
  badge?: ReactNode;
  label?: string;
  action?: ReactNode;
  /** Skips the list card so the group can lay out tiles of its own. */
  bare?: boolean;
  className?: string;
  children: ReactNode;
}) {
  const name = label ?? title;
  const body = (
    <>
      {(title || action) && (
        <div className={cn("info-heading", titleIcon && "min-h-8 pointer-coarse:min-h-11", title ? "justify-between" : "justify-end")}>
          {title && (
            <h2 className={cn("min-w-0", titleIcon || badge ? "flex items-center gap-2 [overflow-wrap:anywhere]" : "truncate")}>
              {titleIcon}
              {title}
              {badge}
            </h2>
          )}
          {action}
        </div>
      )}
      {bare ? children : <div className="info-card">{children}</div>}
    </>
  );
  return name === undefined ? (
    <div className={cn("info-sec", className)}>{body}</div>
  ) : (
    <section aria-label={name} className={cn("info-sec", className)}>
      {body}
    </section>
  );
}

export function CollapsibleGroup({
  title,
  summary,
  defaultOpen = false,
  children,
}: {
  title: string;
  summary?: ReactNode;
  defaultOpen?: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const [prevDefaultOpen, setPrevDefaultOpen] = useState(defaultOpen);
  if (defaultOpen !== prevDefaultOpen) {
    setPrevDefaultOpen(defaultOpen);
    if (defaultOpen) setOpen(true);
  }
  return (
    <section aria-label={title}>
      <Collapsible open={open} onOpenChange={setOpen}>
        <h2>
          <CollapsibleTrigger className={cn("group", INFO_ROW, "h-8")}>
            <span className="info-label type-row min-w-0 flex-1 truncate text-foreground">{title}</span>
            {summary !== undefined && <span className="info-val type-row shrink-0 tabular-nums">{summary}</span>}
            <ChevronDown
              className="info-chevron size-4 shrink-0 transition-transform group-data-[state=open]:rotate-180 motion-reduce:transition-none"
              aria-hidden="true"
            />
          </CollapsibleTrigger>
        </h2>
        <CollapsibleContent className="collapsible-content pl-4">{children}</CollapsibleContent>
      </Collapsible>
    </section>
  );
}

export function SettingsRow({
  label,
  badge,
  detail,
  icon,
  error,
  selected,
  wide,
  stacked,
  children,
}: {
  label: string;
  badge?: ReactNode;
  detail?: ReactNode;
  icon?: ReactNode;
  error?: ErrorLike | null;
  selected?: boolean;
  wide?: boolean;
  stacked?: boolean;
  children: (id: string) => ReactNode;
}) {
  const id = useId();
  const labelText = (
    <label
      htmlFor={id}
      title={label}
      onMouseEnter={(event) => {
        if (event.currentTarget.closest(".settings-workspace, .composer-model-editor")) showOverflowTitle(event);
      }}
      className="info-label type-row truncate text-foreground"
    >
      {label}
    </label>
  );
  return (
    <div
      data-slot="settings-row"
      data-selected={selected || undefined}
      className={cn(
        INFO_ROW,
        "flex-wrap justify-between gap-x-4",
        stacked ? "flex-col items-stretch gap-y-2 py-2" : detail ? "min-h-10 py-2" : undefined,
      )}
    >
      <div className={cn("info-lead flex items-center gap-2", wide ? "min-w-0 shrink-0" : "min-w-28 flex-1")}>
        {icon && <span className="info-icon flex shrink-0 text-muted-foreground [&_svg]:size-4">{icon}</span>}
        <div className="flex min-w-0 flex-1 flex-col">
          {badge === undefined ? labelText : <div className="flex min-w-0 items-center gap-2">{labelText}{badge}</div>}
          {detail && <div className="info-detail type-meta mt-0.5 text-muted-foreground">{detail}</div>}
        </div>
      </div>
      <div className={cn("flex max-w-full items-center gap-2", stacked ? "w-full" : cn("justify-end", wide ? "min-w-0 flex-1" : "ml-auto shrink-0"))}>{children(id)}</div>
      {error && (
        <div className="min-w-0 basis-full">
          <RowError error={error} />
        </div>
      )}
    </div>
  );
}

export function InfoAction({ danger = false, className, ...props }: ComponentProps<"button"> & { danger?: boolean }) {
  return <button type="button" className={cn("info-action touch-target", danger && "info-action-danger", className)} {...props} />;
}

export function ReadonlyValue({ id, title, children }: { id?: string; title?: string; children: ReactNode }) {
  return (
    <span id={id} title={title} className="info-val type-row truncate tabular-nums">
      {children}
    </span>
  );
}

export function RowError({ error, children }: { error?: ErrorLike; children?: ReactNode }) {
  return (
    <p role="alert" title={error === undefined ? undefined : errorTitle(error)} className="type-meta-wrap mt-1 mb-1 text-danger [overflow-wrap:anywhere]">
      {error === undefined ? children : errorLine(error)}
    </p>
  );
}

export interface TargetRowQuestion {
  /** Which operation on which subject, such as sign-out and the account id: two accounts can share every word. A new id, text or verb starts its own half second without presses. */
  id: string;
  text: string;
  /** The exact verb, such as Sign out. */
  verb: string;
  onConfirm: () => void;
  onCancel: () => void;
  busy?: boolean;
  /** Something else runs. The verb is gray, and Cancel still works. */
  off?: boolean;
}

export interface TargetRowSwap {
  /** Where its text is typed. The field takes the place of the label too, unless keepsLabel. */
  field?: ReactNode;
  keepsLabel?: boolean;
  /** One or two buttons that end it, such as Cancel and Save. */
  buttons: ReactNode;
  /** It waits for somebody else, such as the other computer. */
  busy?: boolean;
  /** Escape in the row ends it instead of closing the window. */
  onEscape?: () => void;
}

export interface TargetRowColumn {
  /** The id of the visible heading over this column. */
  headerId: string;
  control: ReactNode;
}

interface TargetRowName {
  code?: boolean;
  file?: boolean;
  label: string;
  error?: string | null;
  /** The state of the row was not read, so it shows only its name, with a loader while the answer is on its way, and takes no press. */
  unknown?: "loading" | "failed" | undefined;
}

type TargetSettingsRowProps = TargetRowName & (
  | {
      /** One muted text, or a Loader while something installs. */
      value?: ReactNode;
      /** Copies or resets what this row holds. Return true, or a promise of it, to show a check once it is done. */
      inlineAction?: { kind: "copy" | "reset"; label: string; onClick: () => unknown } | undefined;
      control?: ReactNode;
      /** Opens the page of this row. The whole row does it unless the row has another control. */
      onOpen?: () => void;
      /** The row does or asks something right here instead of opening a page, such as Sign out or Archive, so it has no arrow. */
      acts?: boolean;
      /** The row unfolds what is under it instead of opening a page. */
      expanded?: boolean;
      /** What this row does runs right now. */
      busy?: boolean;
      /** The row cannot be used now, such as while something else runs. It only goes gray. */
      off?: boolean;
      /** Takes the place of the row while it waits for an answer. */
      question?: TargetRowQuestion | null;
      columns?: undefined;
      swap?: undefined;
    }
  | {
      /** The whole row is a field or a sentence to answer for now. The label is that sentence, or names the field. */
      swap: TargetRowSwap;
      columns?: undefined;
      value?: undefined;
      inlineAction?: undefined;
      control?: undefined;
      onOpen?: undefined;
      acts?: undefined;
      expanded?: undefined;
      busy?: undefined;
      off?: undefined;
      question?: undefined;
    }
  | {
      /** One control under each heading of a table, in the order of the headings. */
      columns: readonly TargetRowColumn[];
      value?: undefined;
      inlineAction?: undefined;
      control?: undefined;
      onOpen?: undefined;
      acts?: undefined;
      expanded?: undefined;
      busy?: undefined;
      off?: undefined;
      question?: undefined;
      swap?: undefined;
    }
);

/** Shows a check for a moment after a press that worked. Only the latest press counts. */
function useDoneMark(): [boolean, (result: unknown) => void] {
  const [doneAt, setDoneAt] = useState<number | null>(null);
  const latest = useRef(0);
  useEffect(() => {
    if (doneAt === null) return;
    const timer = setTimeout(() => setDoneAt(null), COPIED_RESET_MS);
    return () => clearTimeout(timer);
  }, [doneAt]);
  const show = async (result: unknown) => {
    const press = ++latest.current;
    setDoneAt(null);
    if (await result === true && press === latest.current) setDoneAt(press);
  };
  return [doneAt !== null, (result) => void show(result)];
}

/** Puts the focus on the way out of a question, and back into the row when the question took it along. */
function useAskedFocus(row: RefObject<HTMLElement | null>, asks: boolean): void {
  const asked = useRef(asks);
  useLayoutEffect(() => {
    if (asked.current === asks) return;
    asked.current = asks;
    if (!asks && document.activeElement !== document.body) return;
    row.current?.querySelector<HTMLElement>(asks ? "[data-out]" : "button")?.focus({ preventScroll: true });
  }, [asks, row]);
}

/** While the state of a row is unknown, only its name is left, so it claims nothing and there is nothing to press. */
const knownOf = ({ unknown, ...row }: TargetSettingsRowProps): Omit<TargetSettingsRowProps, "unknown"> => (
  unknown === undefined ? row : { label: row.label, off: unknown === "failed", value: unknown === "loading" && <TargetLoader size="button" late /> }
);

/** Target look: a name on the left and at most one value and one control on the right. */
export function TargetSettingsRow(props: TargetSettingsRowProps) {
  const { label, file, code, value, inlineAction, control, onOpen, acts = false, expanded, busy = false, off = false, question, swap, columns, error, ...rest } = knownOf(props);
  // As the trigger of a popover, the row gets the props of its button from Radix. A view never writes them.
  const trigger: ComponentProps<"button"> = rest;
  const floats = trigger["aria-haspopup"] !== undefined;
  const name = useId();
  const note = useId();
  const row = useRef<HTMLDivElement>(null);
  const [done, showDone] = useDoneMark();
  const asks = question != null;
  useAskedFocus(row, asks);
  const guard = usePressGuard(JSON.stringify([question?.id, question?.text, question?.verb]));
  const instead: TargetRowSwap | undefined = question ? {
    onEscape: () => { if (!question.busy) question.onCancel(); },
    buttons: (
      <>
        <TargetButton data-out="" off={question.busy ?? false} {...guard("cancel", question.onCancel, question.busy !== true)}>Cancel</TargetButton>
        <TargetButton kind="stop" busy={question.busy ?? false} off={question.off ?? false} {...guard("confirm", question.onConfirm, !question.busy && !question.off)}>{question.verb}</TargetButton>
      </>
    ),
  } : swap;
  const failed = error != null && error !== "";
  const hasValue = value !== undefined && value !== null && value !== false && value !== "";
  const hasControl = inlineAction !== undefined || (control !== undefined && control !== null && control !== false);
  const Turn = expanded ? TargetChevronUp : floats || expanded === false ? TargetChevronDown : TargetChevronRight;
  const nameText = <TruncatedText id={name} className="t-set-name">{label}</TruncatedText>;
  const valueText = hasValue && <TruncatedText className="t-set-value">{value}</TruncatedText>;
  const loader = <span className="t-set-busy"><TargetLoader size="button" /></span>;
  const opens = onOpen !== undefined || floats;
  const turns = opens && !acts;
  const still = busy || off;
  const main = (
    <>
      {busy && !hasValue && loader}
      {file && <span className="t-slot mr-3"><TargetFileText /></span>}
      {nameText}
      {(opens || !hasControl) && (hasValue || turns) && <span className="t-set-end">{busy && hasValue && loader}{valueText}{turns && <span className="t-set-turn"><Turn /></span>}</span>}
    </>
  );
  if (instead) {
    const { field, keepsLabel = false, buttons, busy: waits = false, onEscape } = instead;
    const text = question?.text ?? label;
    return (
      <div ref={row} role="group" aria-label={text} className="t-set" data-swapped={field ? "field" : "text"} data-asks={onEscape && ""} onKeyDown={(event) => {
        if (event.key !== "Escape" || !onEscape || event.nativeEvent.isComposing) return;
        event.stopPropagation();
        onEscape();
      }}>
        <div className="t-set-row">
          {waits && loader}
          {(!field || keepsLabel) && <span className="t-set-name">{text}</span>}
          {field && <div className="t-set-field">{field}</div>}
          <span className="t-set-end">{buttons}</span>
        </div>
      </div>
    );
  }
  return (
    <div ref={row} className="t-set" data-code={code || undefined} data-opens={(opens && !still) || undefined} data-off={(off && !busy) || undefined} data-error={failed || undefined}>
      <div className="t-set-row" role="group" aria-labelledby={name} aria-describedby={failed ? note : undefined}>
        {opens
          ? <button
              aria-expanded={expanded}
              {...trigger}
              type="button"
              className="t-set-main"
              aria-disabled={still || undefined}
              onClick={(event) => {
                if (still) return;
                trigger.onClick?.(event);
                onOpen?.();
              }}
            >
              {main}
            </button>
          : <div className="t-set-main">{main}</div>}
        {columns?.map((column) => <span key={column.headerId} role="group" aria-labelledby={`${name} ${column.headerId}`} className="t-set-column">{column.control}</span>)}
        {hasControl && (
          <span className="t-set-end">
            {!opens && <>{busy && hasValue && loader}{valueText}</>}
            {inlineAction && (
              <TargetIconButton quiet aria-label={done ? "Done" : inlineAction.label} onClick={() => showDone(inlineAction.onClick())}>
                {done ? <TargetCheck /> : inlineAction.kind === "copy" ? <TargetCopy /> : <TargetReset />}
              </TargetIconButton>
            )}
            {control}
          </span>
        )}
      </div>
      {failed && <p id={note} role="alert" className="t-field-note">{error}</p>}
    </div>
  );
}
