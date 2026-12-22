import type { ReactNode } from "react";
import { PRODUCT_NAME, type UpdateAvailable } from "../../shared/index.ts";
import { cn } from "../lib/utils.ts";
import { useMobileShell } from "../shell-layout.ts";
import { Button } from "../ui/button.tsx";
import { Download, ExternalLink } from "../ui/icons.ts";
import { BusyIcon } from "../ui/status-glyphs.tsx";
import {
  INSTALLER_PLATFORM_LABELS,
  dismissUpdate,
  downloadOfferOf,
  updateStatusLine,
  useCheckForUpdates,
  useDismissedUpdate,
  useUpdateStatus,
} from "../update-model.ts";
import { INLINE_LINK_CLASS } from "./Deliverables.tsx";
import { INFO_ROW, InfoAction, ReadonlyValue, SettingsGroup, SettingsRow } from "./SettingsList.tsx";

const INLINE_ACTION = "info-action touch-target";

function InlineLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a className={INLINE_ACTION} href={href} target="_blank" rel="noreferrer">
      {children}
    </a>
  );
}

function ReleaseNotes({ href }: { href: string }) {
  if (!useMobileShell()) {
    return <a className={INLINE_LINK_CLASS} href={href} target="_blank" rel="noreferrer">Release notes</a>;
  }
  return (
    <InlineLink href={href}>
      Release notes
      <ExternalLink className="size-3" aria-hidden="true" />
    </InlineLink>
  );
}

function Details({ children }: { children: ReactNode }) {
  return <span className="info-actions">{children}</span>;
}

function DownloadRow({ offer }: { offer: UpdateAvailable }) {
  const dismissed = useDismissedUpdate() === offer.latestVersion;
  const { installer, platformTarget } = offer;
  const platform = platformTarget === "other" ? null : INSTALLER_PLATFORM_LABELS[platformTarget];
  return (
    <SettingsRow
      label={`v${offer.latestVersion} available`}
      detail={
        <Details>
          <ReleaseNotes href={offer.releaseUrl} />
          {installer && <InlineLink href={installer.sha256Url}>SHA-256</InlineLink>}
          {!dismissed && (
            <button type="button" className={INLINE_ACTION} onClick={() => dismissUpdate(offer.latestVersion)}>
              Skip this version
            </button>
          )}
        </Details>
      }
    >
      {() =>
        installer &&
        platform && (
          <Button asChild size="sm" className="h-7">
            <a href={installer.downloadUrl} target="_blank" rel="noreferrer">
              <Download aria-hidden="true" />
              Download for {platform}
            </a>
          </Button>
        )
      }
    </SettingsRow>
  );
}

export function UpdateSettings({ titled = true }: { titled?: boolean }) {
  const { data: status, isError, isFetching } = useUpdateStatus();
  const check = useCheckForUpdates();
  const offer = downloadOfferOf(status);
  const checking = check.isPending || (status === undefined && isFetching);
  const failed = check.isError || (status === undefined && isError);
  const line = failed || offer === null ? updateStatusLine(status, failed) : undefined;
  const notes = offer === null && status !== undefined ? status.releaseUrl : undefined;
  return (
    <SettingsGroup {...(titled ? { title: "Updates" } : { label: "Updates" })}>
      <SettingsRow
        label={status === undefined ? PRODUCT_NAME : `${PRODUCT_NAME} v${status.currentVersion}`}
        badge={status?.installKind === "source" ? <span className="tool-badge type-meta shrink-0 px-2 py-0.5 font-medium">Source</span> : undefined}
      >
        {(id) => line !== undefined && <ReadonlyValue id={id}>{line}</ReadonlyValue>}
      </SettingsRow>
      <div className="pt-1 pb-1">
        <Details>
          <InfoAction disabled={checking} onClick={() => check.mutate()}>
            {checking && <BusyIcon className="size-4" aria-hidden="true" />}
            Check for updates
          </InfoAction>
          {notes !== undefined && <ReleaseNotes href={notes} />}
        </Details>
      </div>
      {offer && <DownloadRow offer={offer} />}
    </SettingsGroup>
  );
}

export function AboutSettings() {
  const { data: status, isError, isFetching } = useUpdateStatus();
  const check = useCheckForUpdates();
  const offer = downloadOfferOf(status);
  const checking = check.isPending || (status === undefined && isFetching);
  const failed = check.isError || (status === undefined && isError);
  const line = failed || offer === null ? updateStatusLine(status, failed) : undefined;
  const notes = offer === null && status !== undefined ? status.releaseUrl : undefined;
  return (
    <SettingsGroup label="About">
      <div data-slot="settings-row" className={cn(INFO_ROW, "settings-version-row flex-wrap gap-x-4")}>
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <span className="info-label type-control text-foreground">Version</span>
          <div className="settings-version-state flex min-w-0 flex-wrap gap-x-2 type-meta-wrap text-muted-foreground">
            <span aria-live="polite" className="flex flex-wrap items-baseline gap-x-2">
              {status !== undefined && <span>{`v${status.currentVersion}`}</span>}
              {status?.installKind === "source" && <span className="tool-badge type-meta shrink-0 px-2 py-0.5 font-medium">Source</span>}
              {line !== undefined && (
                <span className="inline-flex items-center gap-2">
                  <span aria-hidden="true" className={cn("size-2 shrink-0 rounded-full", failed || status?.status === "unavailable" ? "bg-caution" : "bg-success")} />
                  {line}
                </span>
              )}
            </span>
            {notes !== undefined && <ReleaseNotes href={notes} />}
          </div>
        </div>
        <Details>
          <InfoAction disabled={checking} onClick={() => check.mutate()}>
            {checking && <BusyIcon className="size-4" aria-hidden="true" />}
            Check for updates
          </InfoAction>
        </Details>
      </div>
      {offer && <DownloadRow offer={offer} />}
    </SettingsGroup>
  );
}
