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

/** `turn` is the last output turn a Continue resumes; `notice` is its failed continuation, whose reason and session are the latest. */
export interface ContinuableTurn {
  turn: TurnSummary;
  notice: Message | null;
}

/** The last output turn when it and the conversation's last turn both failed, and every turn/message after it stays on that failed continuation chain. */
export function continuableTurn(messages: readonly Message[], turns: readonly TurnSummary[] | undefined): ContinuableTurn | null {
  if (turns === undefined) return null;
  const latest = turns.at(-1);
  if (latest?.status !== "ended" || latest.outcome !== "failed") return null;
  const anchorIdx = turns.findLastIndex((t) => t.firstOutputId !== null);
  const turn = anchorIdx === -1 ? undefined : turns[anchorIdx];
  if (turn === undefined || turn.status !== "ended" || turn.outcome !== "failed" || turn.failureReason === null) return null;
  let userAfter = false;
  for (let i = messages.length - 1; i >= 0 && messages[i]!.id > turn.firstOutputId!; i--) {
    const m = messages[i]!;
    const event = systemEventOf(m);
    if (event?.event === "turn.continued" && event.turnId === turn.id) {
      if (m.status !== "failed" || userAfter) return null;
      if (turns.slice(anchorIdx + 1).some((t) => t.status !== "ended" || t.outcome !== "failed")) return null;
      return { turn, notice: m };
    }
    if (m.sender === "user") userAfter = true;
  }
  return latest.id === turn.id ? { turn, notice: null } : null;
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
  "flex h-8 w-full cursor-pointer items-center rounded-pill px-3 text-left type-control text-foreground transition-colors hover:bg-hover focus-visible:outline-2 focus-visible:outline-border-focus pointer-coarse:min-h-11";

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
    resume.continueTurn(turn.id, vendor).then(() => setPhase("idle"), () => setPhase("error"));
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
