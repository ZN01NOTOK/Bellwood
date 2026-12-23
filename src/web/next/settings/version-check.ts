import type { RefObject } from "react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { UpdateAvailable } from "../../../shared/index.ts";
import { ANSWERED_NOTICE_MS } from "../../limits.ts";
import { downloadOfferOf, useCheckForUpdates, useUpdateStatus } from "../../update-model.ts";

export interface VersionCheck {
  /** Undefined until this computer has answered once. */
  readonly version: string | undefined;
  readonly fromSource: boolean;
  readonly offer: UpdateAvailable | null;
  readonly checking: boolean;
  /** For a moment after a check that found nothing newer. */
  readonly upToDate: boolean;
  /** The check that could not finish, until it is dismissed or works again. */
  readonly failure: { readonly id: string; readonly retrying: boolean } | null;
  readonly check: () => void;
  readonly dismiss: () => void;
}

export function useVersionCheck(): VersionCheck {
  const { data: status, isError, isFetching, dataUpdatedAt } = useUpdateStatus();
  const { mutate, isPending, isError: checkFailed, isSuccess, data: checked, submittedAt } = useCheckForUpdates();
  const [retrying, setRetrying] = useState(false);
  // Both name a check by when it was sent. Background retries send none, so they bring back nothing that was dismissed.
  const [dismissed, setDismissed] = useState<number | null>(null);
  const [settled, setSettled] = useState<number | null>(null);

  // An answer that could not reach the releases says nothing about the update found before it, so its checksum stays.
  const answered = downloadOfferOf(status);
  const isUnanswered = status?.status === "unavailable";
  const [found, setFound] = useState(answered);
  if (!isUnanswered && found !== answered) setFound(answered);

  const upToDate = isSuccess && checked.status === "up_to_date" && settled !== submittedAt;
  useEffect(() => {
    if (!upToDate) return;
    const timer = setTimeout(() => setSettled(submittedAt), ANSWERED_NOTICE_MS);
    return () => clearTimeout(timer);
  }, [upToDate, submittedAt]);

  const checking = isPending || (status === undefined && isFetching);
  const fromSource = status?.installKind === "source";
  // A later background answer outdates a check that failed.
  const failed = status === undefined ? isError || checkFailed : status.status === "unavailable" || (checkFailed && submittedAt >= dataUpdatedAt);
  const isShown = !fromSource && dismissed !== submittedAt && (failed ? !checking || retrying : checking && retrying);

  return {
    version: status?.currentVersion,
    fromSource,
    offer: isUnanswered ? found : answered,
    checking,
    upToDate,
    failure: isShown ? { id: `update-check-${submittedAt}`, retrying: checking } : null,
    check: () => {
      if (checking) return;
      setRetrying(failed && dismissed !== submittedAt);
      mutate();
    },
    dismiss: () => setDismissed(submittedAt),
  };
}

/**
 * Moves the focus to `target` when the control that had it left the page. Without a target the window holds the focus
 * until there is one again. A focus that went elsewhere meanwhile stays where it is.
 */
export function useKeptFocus(target: RefObject<HTMLElement | null>, shown: string): void {
  const last = useRef(shown);
  const waits = useRef(false);
  useLayoutEffect(() => {
    if (last.current === shown) return;
    last.current = shown;
    const active = document.activeElement;
    const isLost = active === document.body || (waits.current && active?.getAttribute("role") === "dialog");
    waits.current = isLost && target.current === null;
    if (isLost) target.current?.focus({ preventScroll: true });
  }, [target, shown]);
}
