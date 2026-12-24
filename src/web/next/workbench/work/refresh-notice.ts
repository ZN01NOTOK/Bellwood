import { useLayoutEffect, useRef, useState } from "react";
import type { RefObject } from "react";
import type { ReadError, WorkResult } from "../../../data-view.ts";

interface Failures {
  /** Counts the checks that failed, which tells one notice from the next. */
  readonly round: number;
  readonly errors: readonly ReadError[];
  readonly dismissed: boolean;
}

export interface RefreshNotice {
  readonly id: string;
  readonly busy: boolean;
  readonly retry: () => void;
  readonly dismiss: () => void;
}

export type RefreshSource = Pick<WorkResult, "failure" | "checking" | "restart"> & { view: { error: ReadError | null } };

const NO_FAILURES: Failures = { round: 0, errors: [], dismissed: false };

/**
 * Set while rows on show could not be confirmed. It stays through another try, and once dismissed it is gone until
 * another check fails. `stripRef` goes around the notice, whose focus moves to the way back when it goes away.
 */
export function useRefreshNotice(lists: readonly RefreshSource[], isShown: boolean, bodyRef: RefObject<HTMLElement | null>) {
  const [failures, setFailures] = useState(NO_FAILURES);
  // A list says what failed only while nothing is on its way, but keeps the error itself until an answer comes.
  const errors = lists.flatMap(({ failure, view }) => (failure === "check" && view.error ? [view.error] : []));
  const fresh = errors.filter((error) => !failures.errors.includes(error));
  if (fresh.length > 0) {
    const open = failures.errors.filter((error) => lists.some(({ view }) => view.error === error));
    setFailures({ round: failures.round + 1, errors: [...open, ...fresh], dismissed: false });
  }
  const unconfirmed = lists.filter(({ view }) => view.error !== null && failures.errors.includes(view.error));
  const isOn = isShown && unconfirmed.length > 0 && !failures.dismissed;

  const stripRef = useRef<HTMLDivElement>(null);
  const hadFocus = useRef(false);
  useLayoutEffect(() => {
    if (isOn) {
      hadFocus.current = stripRef.current?.contains(document.activeElement) ?? false;
      return;
    }
    if (hadFocus.current && document.activeElement === document.body) {
      bodyRef.current?.closest("section")?.querySelector<HTMLButtonElement>("button:enabled")?.focus({ preventScroll: true });
    }
    hadFocus.current = false;
  });

  const notice: RefreshNotice | null = isOn ? {
    id: `refresh:${failures.round}`,
    busy: unconfirmed.some((list) => list.checking),
    retry: () => {
      hadFocus.current = true;
      for (const list of unconfirmed) list.restart();
    },
    dismiss: () => {
      hadFocus.current = true;
      setFailures((now) => ({ ...now, dismissed: true }));
    },
  } : null;
  return { notice, stripRef };
}
