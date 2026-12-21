import { StatusShimmer } from "./StatusShimmer.tsx";
import { TriangleAlert, WifiOff, X } from "../ui/icons.ts";
import { memo, useCallback, useRef, useState } from "react";
import { HEALTH_FAILURE_THRESHOLD, healthEntryKey, normalizeHealthVendor, type HealthEntry } from "../../shared/index.ts";
import { describeFailure } from "../../shared/errors.ts";
import { offlineNoticeText, type OfflineNotice } from "../devices.ts";
import { HEADER_ICON, MINUTE_TICK_MS } from "../limits.ts";
import { cn } from "../lib/utils.ts";
import { useNow } from "../useNow.ts";

const PILL = "flex w-fit max-w-full items-center gap-2 rounded-sm border border-border bg-panel px-4 py-2 text-minor text-foreground";
const ICON = "size-4 shrink-0";
const PILL_ACTION = "touch-target shrink-0 cursor-pointer font-medium text-brand-ink underline decoration-[color-mix(in_srgb,var(--brand-ink)_40%,var(--panel))] underline-offset-3 hover:decoration-brand-ink focus-visible:outline-2 focus-visible:outline-border-focus";
const PILL_DISMISS =
  "touch-target flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-xs text-muted-foreground transition-colors hover:bg-hover-strong hover:text-foreground focus-visible:outline-2 focus-visible:outline-border-focus focus-visible:outline-offset-1 disabled:cursor-default disabled:text-disabled-foreground disabled:hover:bg-transparent disabled:hover:text-disabled-foreground";

function OfflinePill({ notice }: { notice: OfflineNotice }) {
  const text = offlineNoticeText(notice, useNow(MINUTE_TICK_MS));
  return (
    <div className={PILL} role="status" data-severity="info">
      <WifiOff className={cn(ICON, "text-muted-foreground")} aria-hidden="true" />
      <span className="min-w-0 truncate" title={text}>{text}</span>
    </div>
  );
}

export const Notices = memo(function Notices({
  health,
  reconnecting,
  offline = null,
  readOnly = false,
  listFailed = false,
  onManageProviders,
  onDismissHealth,
}: {
  health: HealthEntry[];
  reconnecting: boolean;
  offline?: OfflineNotice | null;
  readOnly?: boolean;
  listFailed?: boolean;
  onManageProviders?: () => void;
  onDismissHealth?: (entry: HealthEntry) => void | Promise<void>;
}) {
  const [dismissingKeys, setDismissingKeys] = useState<ReadonlySet<string>>(() => new Set());
  const inFlightRef = useRef<Set<string>>(new Set());
  const dismissDisabled = readOnly || offline !== null || reconnecting;

  const handleDismiss = useCallback(
    (entry: HealthEntry) => {
      if (onDismissHealth === undefined || dismissDisabled) return;
      const key = healthEntryKey(entry);
      if (inFlightRef.current.has(key)) return;
      inFlightRef.current.add(key);
      setDismissingKeys((prev) => {
        if (prev.has(key)) return prev;
        const next = new Set(prev);
        next.add(key);
        return next;
      });
      void Promise.resolve()
        .then(() => onDismissHealth(entry))
        .catch(() => {})
        .finally(() => {
          inFlightRef.current.delete(key);
          setDismissingKeys((prev) => {
            if (!prev.has(key)) return prev;
            const next = new Set(prev);
            next.delete(key);
            return next;
          });
        });
    },
    [onDismissHealth, dismissDisabled],
  );

  if (health.length === 0 && !reconnecting && offline === null && !listFailed) return null;
  return (
    <div className="chat-column flex shrink-0 flex-wrap items-start gap-2 pt-3 pb-2">
      {health.map((entry) => {
        const key = healthEntryKey(entry);
        const failure = describeFailure(entry.lastError ?? "", { unknown: "raw", vendor: normalizeHealthVendor(entry.module, entry.vendor) });
        const severity = entry.consecutiveFailures >= HEALTH_FAILURE_THRESHOLD ? "error" : "warn";
        const fixable = onManageProviders !== undefined && (failure.kind === "missing" || failure.kind === "start");
        const dismissing = dismissingKeys.has(key);
        return (
          <div
            key={key}
            className={cn(PILL, "items-start", onDismissHealth !== undefined && "py-1.5 pr-2 pl-4")}
            role="alert"
            data-severity={severity}
          >
            <span className="flex h-6 shrink-0 items-center" aria-hidden="true">
              <TriangleAlert className={cn(ICON, severity === "error" ? "text-danger" : "text-warn-foreground")} />
            </span>
            <div className="flex min-h-6 min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1 py-0.5 leading-5">
              <span className="max-w-full min-w-0 break-words" title={failure.raw}>
                {failure.text}
              </span>
              {fixable && (
                <button type="button" className={PILL_ACTION} onClick={onManageProviders}>
                  Manage providers…
                </button>
              )}
            </div>
            {onDismissHealth !== undefined && (
              <button
                type="button"
                aria-label={`Dismiss ${failure.text}`}
                title="Dismiss"
                disabled={dismissDisabled || dismissing}
                className={PILL_DISMISS}
                onClick={() => handleDismiss(entry)}
              >
                <X {...HEADER_ICON} aria-hidden="true" />
              </button>
            )}
          </div>
        );
      })}
      {offline !== null && <OfflinePill notice={offline} />}
      {listFailed && (
        <div className={PILL} role="status" data-severity="info">
          <span>Can't see other devices right now</span>
          <StatusShimmer className="text-muted-foreground" text="Retrying…" />
        </div>
      )}
      {reconnecting && (
        <div className={PILL} data-severity="info">
          <StatusShimmer text="Reconnecting…" />
        </div>
      )}
    </div>
  );
});

export function PinNotice({ notice, dismiss, inline = false }: { inline?: boolean; notice: { text: string; severity: "info" | "error" } | null; dismiss: () => void }) {
  if (!notice) return null;
  const error = notice.severity === "error";
  return (
    <div className={inline ? "shrink-0 py-2" : "pointer-events-none absolute inset-x-0 top-14 z-10 flex justify-center px-3"}>
      <div className={cn(PILL, "pointer-events-auto", !inline && "shadow-lg")} role={error ? "alert" : "status"} data-severity={notice.severity}>
        {error && <TriangleAlert className={cn(ICON, "text-danger")} aria-hidden="true" />}
        <span className="min-w-0 break-words" title={notice.text}>{notice.text}</span>
        <button type="button" className={PILL_DISMISS} aria-label="Dismiss" onClick={dismiss}><X className="size-4" /></button>
      </div>
    </div>
  );
}
