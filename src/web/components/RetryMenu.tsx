import { Slot } from "@radix-ui/react-slot";
import { useMemo, useState, type ReactElement } from "react";
import { pickableVendorCatalogs, systemEventOf, vendorLabel, type AgentVendor, type Message, type MessageId, type ModelCatalog } from "../../shared/index.ts";
import type { Failure } from "../../shared/errors.ts";
import type { TurnId, TurnSummary } from "../../shared/turn.ts";
import { cn } from "../lib/utils.ts";
import { useModelCatalogs } from "../models.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover.tsx";

/** What a failed PM turn can resume on; absent outside live PM chats. */
export interface ResumeContext {
  current: AgentVendor;
  fallback: AgentVendor | null;
  /** True once the turn that took this message produced output, so a provider switch would replay its side effects. */
  spent: (messageId: MessageId) => boolean;
  continueTurn: (turnId: TurnId, vendor?: AgentVendor) => Promise<unknown>;
}

const SWITCHABLE: ReadonlySet<Failure["kind"]> = new Set<Failure["kind"]>(["quota", "auth", "account_blocked", "missing"]);

export function switchableFailure(kind: Failure["kind"] | undefined): boolean {
  return kind !== undefined && SWITCHABLE.has(kind);
}

/** `turn` is the failed turn a Continue resumes; `anchorId` is the output turn that shows the key. */
export interface ContinuableTurn {
  anchorId: TurnId;
  turn: TurnSummary;
}

/** The output turn a failed, zero-output Continue turn was resuming. */
function failedContinuationOf(messages: readonly Message[], turn: TurnSummary): TurnId | null {
  if (turn.inputs.length === 0) return null;
  const ids = new Set(turn.inputs.map((input) => input.messageId));
  const first = Math.min(...ids);
  for (let i = messages.length - 1; i >= 0 && messages[i]!.id >= first; i--) {
    const message = messages[i]!;
    const event = ids.has(message.id) ? systemEventOf(message) : null;
    if (event?.event === "turn.continued" && message.status === "failed") return event.turnId;
  }
  return null;
}

/** The conversation's last turn when it failed after producing output, or failed before output while continuing such a turn, with no Continue pending. */
export function continuableTurn(messages: readonly Message[], turns: readonly TurnSummary[] | undefined): ContinuableTurn | null {
  const last = turns?.at(-1);
  if (last === undefined || last.outcome !== "failed" || last.failureReason === null) return null;
  if (last.firstOutputId === null) {
    const anchorId = failedContinuationOf(messages, last);
    const anchor = anchorId === null ? undefined : turns!.find((t) => t.id === anchorId);
    return anchor === undefined || anchor.firstOutputId === null ? null : { anchorId: anchor.id, turn: last };
  }
  for (let i = messages.length - 1; i >= 0 && messages[i]!.id > last.firstOutputId; i--) {
    const event = systemEventOf(messages[i]!);
    if (event?.event === "turn.continued" && event.turnId === last.id && messages[i]!.status !== "failed") return null;
  }
  return { anchorId: last.id, turn: last };
}

export function inputSpent(turns: readonly TurnSummary[] | undefined, messageId: MessageId): boolean {
  const turn = turns?.findLast((t) => t.inputs.some((input) => input.messageId === messageId));
  return turn !== undefined && turn.firstOutputId !== null;
}

const NO_VENDORS: readonly AgentVendor[] = [];

export function resumeVendors(catalogs: readonly ModelCatalog[], current: AgentVendor, fallback: AgentVendor | null): readonly AgentVendor[] {
  const vendors = pickableVendorCatalogs(catalogs, current).map((c) => c.vendor).filter((v) => v !== current);
  return fallback !== null && vendors.includes(fallback) ? [fallback, ...vendors.filter((v) => v !== fallback)] : vendors;
}

const MENU_ITEM =
  "flex h-8 w-full cursor-pointer items-center rounded-xs px-2 text-left type-control text-foreground transition-colors hover:bg-hover focus-visible:outline-2 focus-visible:outline-border-focus pointer-coarse:min-h-11";

/** Wraps a Retry or Continue trigger; with other providers to switch to it opens a menu, otherwise a click resumes in place. */
export function RetryMenu({
  verb,
  context,
  align,
  onPick,
  children,
}: {
  verb: "Retry" | "Continue";
  context: Pick<ResumeContext, "current" | "fallback"> | null;
  align: "start" | "end";
  onPick: (vendor?: AgentVendor) => void;
  children: ReactElement;
}) {
  const [open, setOpen] = useState(false);
  const catalogs = useModelCatalogs(context !== null);
  const current = context?.current;
  const fallback = context?.fallback ?? null;
  const vendors = useMemo(() => (current === undefined ? NO_VENDORS : resumeVendors(catalogs, current, fallback)), [catalogs, current, fallback]);
  if (vendors.length === 0) return <Slot onClick={() => onPick()}>{children}</Slot>;
  const pick = (vendor?: AgentVendor) => {
    setOpen(false);
    onPick(vendor);
  };
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>{children}</PopoverTrigger>
      <PopoverContent variant="menu" align={align} sideOffset={4} role="menu" aria-label={verb}>
        <button type="button" role="menuitem" className={MENU_ITEM} onClick={() => pick()}>
          {verb}
        </button>
        {vendors.map((vendor) => (
          <button key={vendor} type="button" role="menuitem" className={MENU_ITEM} onClick={() => pick(vendor)}>
            {`${verb} with ${vendorLabel(vendor)}`}
          </button>
        ))}
      </PopoverContent>
    </Popover>
  );
}

export const RESUME_KEY =
  "touch-target text-minor text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-border-focus disabled:cursor-default disabled:text-disabled-foreground";

type ContinuePhase = "idle" | "busy" | "error";

/** Resumes a PM turn that failed after it already produced output, without resending its input. */
export function ContinueKey({ turn, failure, resume }: { turn: TurnSummary; failure: Failure; resume: ResumeContext }) {
  const [phase, setPhase] = useState<ContinuePhase>("idle");
  const go = (vendor?: AgentVendor) => {
    setPhase("busy");
    resume.continueTurn(turn.id, vendor).catch(() => setPhase("error"));
  };
  const context = switchableFailure(failure.kind) ? resume : null;
  return (
    <RetryMenu verb="Continue" context={context} align="start" onPick={go}>
      <button
        type="button"
        className={cn(RESUME_KEY, "w-fit self-start")}
        title={[failure.text, failure.raw].filter(Boolean).join("\n")}
        disabled={phase === "busy"}
        data-continue-turn={turn.id}
      >
        {phase === "busy" ? "Continuing…" : phase === "error" ? "Continue failed. Try again" : "Failed. Continue"}
      </button>
    </RetryMenu>
  );
}
