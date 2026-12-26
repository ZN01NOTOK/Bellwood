import { API_ERRORS } from "../shared/errors.ts";
import { MAX_PENDING_CARDS_PER_PM, type PendingCard, type PmId, type WaitingCardRow } from "../shared/index.ts";
import { ApiError, type HubClient } from "./client.ts";
import { takesWrites, type DeviceKey } from "./devices.ts";
import { WAITING_CLOCK_SLACK_MS, WAITING_READS, WAITING_REREAD_MS, WAITING_RETRY } from "./limits.ts";
import { endsAccess } from "./read-cache.ts";
import { holdRead } from "./read-scope.ts";
import type { HubState } from "./state.ts";
import { bucketOf, expiredIn, hasRoomAgain, nextExpiry, takesQuestions, type EndedCard, type WaitingAction } from "./waiting-state.ts";

const MAX_TIMER_MS = 2 ** 31 - 1;

/** A computer answers an address it does not know with the general text. For a project that is gone it gives the reason instead. */
const isUnknownAddress = (error: unknown) => error instanceof ApiError && error.status === 404 && error.raw === API_ERRORS.not_found.text;

/** What every computer of one window shares: how many lists are read at once. */
export class WaitingBudget {
  private readonly readers = new Set<WaitingReader>();
  private running = 0;

  join(reader: WaitingReader): void {
    this.readers.add(reader);
  }

  leave(reader: WaitingReader): void {
    this.readers.delete(reader);
  }

  take(): boolean {
    if (this.running >= WAITING_READS.total) return false;
    this.running++;
    return true;
  }

  release(from: WaitingReader): void {
    this.running--;
    // The one that just finished goes last, so a computer with many projects does not hold up the others.
    for (const reader of [...this.readers].sort((a, b) => Number(a === from) - Number(b === from))) reader.poke();
  }
}

interface Host {
  readonly key: DeviceKey;
  readonly client: Pick<HubClient, "fetchPendingCards" | "fetchWaitingCards">;
  readonly state: HubState;
  apply(action: WaitingAction): void;
}

interface Pause { until: number; tries: number }

type Listing = { rows: readonly WaitingCardRow[] | readonly PendingCard[]; seq: number; partial: boolean; serverNow?: number };

/** Reads the lists that the snapshot and the events leave open for one computer, and lets approvals run out on time. */
export class WaitingReader {
  private readonly watched = new Map<PmId, number>();
  private readonly jobs = new Map<PmId, AbortController>();
  private readonly pauses = new Map<PmId, Pause>();
  private snapshotRev = -1;
  /** The computer is from before there was a list. Only a new snapshot can mean that it was updated. */
  private hasNoList = false;
  private alive = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly host: Host;
  private readonly budget: WaitingBudget;

  constructor(host: Host, budget: WaitingBudget) {
    this.host = host;
    this.budget = budget;
  }

  start(): void {
    this.alive = true;
    this.budget.join(this);
    this.poke();
  }

  /** Ends every read and timer. What is watched stays, for when this computer is connected again. */
  stop(): void {
    this.alive = false;
    clearTimeout(this.timer);
    this.abortAll();
    this.pauses.clear();
    this.budget.leave(this);
  }

  /** Keeps a project's list checked against its computer until the returned function runs. */
  watch = (pmId: PmId): (() => void) => {
    this.watched.set(pmId, (this.watched.get(pmId) ?? 0) + 1);
    this.poke();
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      const left = this.watched.get(pmId)! - 1;
      if (left > 0) this.watched.set(pmId, left);
      else this.watched.delete(pmId);
    };
  };

  retry = (pmId: PmId): void => {
    this.pauses.delete(pmId);
    this.host.apply({ type: "waitingRetry", pmId });
  };

  answered(card: EndedCard, { chosenOption, note }: { readonly chosenOption: string | null; readonly note: string }): void {
    this.host.apply({ type: "waitingAnswered", card, chosenOption, note });
  }

  private abortAll(): void {
    for (const job of this.jobs.values()) job.abort();
  }

  private needs(state: HubState, pmId: PmId): boolean {
    const bucket = bucketOf(state.waiting, pmId);
    const { read, uncertain, error, refused } = bucket;
    const { decision, sandbox, app } = state.waiting.cut;
    if (uncertain || refused || error !== undefined || hasRoomAgain(state.waiting, bucket)) return true;
    if (read === null) return this.watched.has(pmId) || decision || sandbox || app;
    return this.watched.has(pmId) && (state.pendingCardsRev[pmId] ?? 0) > read;
  }

  /** Projects whose list has to be read now: those on screen, then those with cards, then the rest. */
  private wanted(state: HubState): PmId[] {
    const rank = (pmId: PmId) => (this.watched.has(pmId) ? 0 : bucketOf(state.waiting, pmId).entries.length > 0 ? 1 : 2);
    return state.pms.filter((pm) => pm.archivedAt == null && this.needs(state, pm.id)).map(({ id }) => id).sort((a, b) => rank(a) - rank(b));
  }

  poke = (): void => {
    if (!this.alive) return;
    const { state } = this.host;
    if (state.snapshotRev !== this.snapshotRev) {
      this.snapshotRev = state.snapshotRev;
      this.hasNoList = false;
      this.pauses.clear();
      this.abortAll();
    }
    const now = Date.now();
    let next = nextExpiry(state.waiting) ?? Infinity;
    if (next <= now) {
      // The other clock may be this far behind. Asking sooner would bring the card back only to drop it again.
      for (const pmId of expiredIn(state.waiting, now)) this.pauses.set(pmId, { until: now + WAITING_CLOCK_SLACK_MS, tries: 0 });
      return this.host.apply({ type: "waitingExpired", now });
    }
    // Lists are left alone while the state on screen is itself still being checked.
    if (!takesWrites(state)) this.abortAll();
    else {
      for (const pmId of this.wanted(state)) {
        const until = this.pauses.get(pmId)?.until ?? 0;
        if (this.jobs.has(pmId)) continue;
        if (until > now) next = Math.min(next, until);
        else if (this.jobs.size >= WAITING_READS.perDevice || !this.budget.take()) break;
        else void this.run(pmId);
      }
    }
    clearTimeout(this.timer);
    if (next < Infinity) this.timer = setTimeout(this.poke, Math.min(next - now, MAX_TIMER_MS));
  };

  private pause(pmId: PmId, again: boolean): void {
    const tries = again ? 0 : (this.pauses.get(pmId)?.tries ?? 0) + 1;
    const wait = again ? WAITING_REREAD_MS : Math.min(WAITING_RETRY.firstMs * 2 ** (tries - 1), WAITING_RETRY.maxMs);
    this.pauses.set(pmId, { until: Date.now() + wait, tries });
  }

  private async run(pmId: PmId): Promise<void> {
    const job = new AbortController();
    this.jobs.set(pmId, job);
    const held = holdRead({ device: this.host.key, pmId });
    const { snapshotRev } = this.host.state;
    const current = () => !job.signal.aborted && held() && this.host.state.snapshotRev === snapshotRev;
    // An answer that never ends must not keep this project from being read again.
    let onAbort = () => {};
    const ended = new Promise<never>((_, reject) => { onAbort = () => reject(job.signal.reason); });
    job.signal.addEventListener("abort", onAbort, { once: true });
    try {
      const reading = this.host.state.waiting.pages ? this.pages(pmId, job.signal, current) : this.plain(pmId, job.signal, current);
      const listing = await Promise.race([reading, ended]);
      if (!current()) return;
      if (listing === null) this.pause(pmId, true);
      else {
        this.pauses.delete(pmId);
        this.host.apply({ type: "waitingRead", pmId, ...listing });
      }
    } catch (error) {
      if (!current()) return;
      this.pause(pmId, false);
      // 404 stands for an archived or removed project, whose cards nobody can answer. For one known to be archived it is no news.
      const gone = error instanceof ApiError && error.status === 404 && takesQuestions(this.host.state, pmId);
      this.host.apply({ type: "waitingFailed", pmId, error, ended: endsAccess(error) || gone });
    } finally {
      job.signal.removeEventListener("abort", onAbort);
      this.jobs.delete(pmId);
      this.budget.release(this);
    }
  }

  private changedSince(pmId: PmId, seq: number): boolean {
    return (this.host.state.pendingCardsRev[pmId] ?? 0) > seq;
  }

  private async plain(pmId: PmId, signal: AbortSignal, current: () => boolean): Promise<Listing | null> {
    // This list does not say when it was made. What had arrived before the request is in it.
    const { seq } = this.host.state;
    // Without a list, what the snapshot and the events name stays, and there may be more.
    const nothing = { rows: [], seq, partial: true };
    if (this.hasNoList) return nothing;
    try {
      const rows = await this.host.client.fetchPendingCards(pmId, signal);
      return this.changedSince(pmId, seq) ? null : { rows, seq, partial: false };
    } catch (error) {
      if (!current() || !isUnknownAddress(error)) throw error;
      this.hasNoList = true;
      return nothing;
    }
  }

  /** Null when the cards changed on the way, so the pages do not belong together. */
  private async pages(pmId: PmId, signal: AbortSignal, current: () => boolean): Promise<Listing | null> {
    let rows: WaitingCardRow[] = [];
    let cursor: string | null = null;
    let restarted = false;
    let last: { seq: number; serverNow: number } | null = null;
    for (;;) {
      try {
        const page = await this.host.client.fetchWaitingCards(pmId, cursor, signal);
        if (!current() || this.changedSince(pmId, page.seq)) return null;
        rows.push(...page.cards);
        last = { seq: page.seq, serverNow: page.serverNow };
        if (page.next === null) return { rows, ...last, partial: false };
        if (page.next === cursor || page.cards.length === 0) throw new Error("The list of waiting cards does not end");
        if (rows.length >= MAX_PENDING_CARDS_PER_PM) return { rows, ...last, partial: true };
        cursor = page.next;
      } catch (error) {
        if (!(error instanceof ApiError)) throw error;
        // More than can be listed: what was read stays, marked as not everything.
        if (error.status === 409 && last !== null) return { rows, ...last, partial: true };
        if (error.status !== 400 || cursor === null || restarted) throw error;
        restarted = true;
        cursor = null;
        rows = [];
      }
    }
  }
}
