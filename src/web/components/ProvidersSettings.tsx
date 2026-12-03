import { ArrowLeft, ChevronLeft, ChevronRight, Loader2, X } from "../ui/icons.ts";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import type { AgentVendor, ProviderStatusItem } from "../../shared/index.ts";
import type { DeviceKey } from "../devices.ts";
import type { ErrorLike } from "../format.ts";
import { cn } from "../lib/utils.ts";
import {
  matchesProviderSheet,
  useProviderSheet,
  type ProviderSheetApi,
  type ProviderSheetTarget,
} from "../settings-drafts.ts";
import {
  extractProviderAuthTargets,
  isProviderAuthFlowActive,
  type ProvidersSettingModel,
  type VendorSyncModel,
} from "../settings-model.ts";
import { providersSheetFitsSplit, useRootRemPx } from "../shell-layout.ts";
import { Button } from "../ui/button.tsx";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select.tsx";
import {
  AccountSummaryValue,
  DOT_CLASS,
  JobLogDisclosure,
  ProviderAccountBody,
  ProviderSignInBody,
  isProviderAuthenticated,
  resolveItemTone,
} from "./ProviderDetailPanels.tsx";
import { INFO_ROW, InfoAction, RowError, SettingsGroup, SettingsRow } from "./SettingsList.tsx";
import { StatusShimmer } from "./StatusShimmer.tsx";
import { VendorSyncDetailBody, VendorSyncDetailFooter, VendorSyncRescanAction, VendorSyncRow } from "./VendorSyncSettings.tsx";

function GitEnvironmentGroup({ model }: { model: ProvidersSettingModel }) {
  const status = model.status;
  const [logOpen, setLogOpen] = useState(false);
  if (!status) return null;
  const gitJob = status.gitJob;
  const running = gitJob?.phase === "running";
  const failed = gitJob?.phase === "failed";
  const visible = (!status.gitInstalled && status.canInstallGit) || running || (failed && !status.gitInstalled);
  if (!visible) return null;

  const hasLog = failed && Boolean(gitJob?.logTail.trim());
  const combinedError: ErrorLike | null =
    model.gitError ?? (failed && gitJob?.error ? gitJob.error : null);

  return (
    <SettingsGroup title="Environment">
      <div data-slot="settings-row">
        <div className={cn(INFO_ROW, running ? "flex-wrap items-center gap-x-3 gap-y-1 py-1" : "h-7.5")}>
          <span className={cn("flex min-w-0 items-center gap-2", running ? "grow basis-56" : "flex-1")}>
            <span aria-hidden="true" className={cn("size-2 shrink-0 rounded-full", running ? "bg-caution" : "bg-muted-foreground/40")} />
            <span className="shrink-0 text-minor text-foreground">Git</span>
            {running ? (
              <span
                title={gitJob.progressLine ?? "Installing…"}
                className="ml-auto flex min-w-0 items-center gap-1.5 text-minor text-muted-foreground"
              >
                <Loader2 className="size-3.5 shrink-0" aria-hidden="true" />
                <StatusShimmer className="min-w-0 truncate" text={gitJob.progressLine ?? "Installing…"} />
              </span>
            ) : (
              <span className="info-val ml-auto shrink-0 text-minor">Not installed</span>
            )}
          </span>
          <span className="info-actions ml-auto shrink-0">
            {hasLog && (
              <InfoAction aria-expanded={logOpen} onClick={() => setLogOpen((v) => !v)}>
                {logOpen ? "Hide log" : "Show log"}
              </InfoAction>
            )}
            {!running && (
              <InfoAction disabled={!status.canInstallGit || model.busyKey === "git"} onClick={() => void model.installGit()}>
                {failed ? "Retry" : "Install"}
              </InfoAction>
            )}
          </span>
        </div>
        {combinedError !== null && <RowError error={combinedError} />}
        <JobLogDisclosure job={gitJob} open={logOpen} />
      </div>
    </SettingsGroup>
  );
}

function ProviderItemRow({
  item,
  selected,
  rowError,
  busyKey,
  buttonRef,
  onInstall,
  onUpdate,
  onCancelJob,
  onOpenSignIn,
  onOpenAccount,
}: {
  item: ProviderStatusItem;
  selected: boolean;
  rowError?: ErrorLike;
  busyKey: string | null;
  buttonRef?: (el: HTMLButtonElement | null) => void;
  onInstall: () => void;
  onUpdate: () => void;
  onCancelJob: (jobId: string) => void;
  onOpenSignIn: () => void;
  onOpenAccount: () => void;
}) {
  const [logOpen, setLogOpen] = useState(false);
  const job = item.job;
  const jobRunning = job?.phase === "running";
  const jobFailed = job?.phase === "failed";
  const hasLog = (jobFailed || jobRunning) && Boolean(job?.logTail.trim());
  const tone = resolveItemTone(item);
  const authenticated = isProviderAuthenticated(item);
  const canOpenAccount = authenticated || (item.installed && item.canSignOut);
  const combinedError: ErrorLike | null =
    rowError ?? (jobFailed && job?.error ? { text: job.kind === "update" ? "Update failed" : "Install failed", raw: job.error } : null);

  const opens = item.installed && !jobRunning ? (canOpenAccount ? "account" : "signin") : null;
  const value = jobRunning ? null : !item.installed ? "Not installed" : authenticated ? (item.accountSummary ?? "Signed in") : "Not signed in";
  const lead = (
    <span className="provider-item-lead flex min-w-0 items-center gap-2">
      <span aria-hidden="true" data-tone={tone} className={cn("size-2 shrink-0 rounded-full", DOT_CLASS[tone])} />
      <span title={item.label} className="max-w-40 shrink-0 truncate text-minor text-foreground">
        {item.label}
      </span>
      {item.version && (
        <span title={item.version} className="provider-row-version min-w-0 shrink truncate text-xs text-muted-foreground tabular-nums">
          {item.version}
        </span>
      )}
    </span>
  );
  const valueText = value !== null && (
    <AccountSummaryValue text={value} className="provider-item-val ml-auto max-w-44 shrink tabular-nums" />
  );

  return (
    <div data-slot="settings-row" data-testid={`provider-row-${item.vendor}`}>
      {opens !== null ? (
        <button
          ref={buttonRef}
          type="button"
          aria-label={opens === "account" ? `Account for ${item.label}` : `Sign in to ${item.label}`}
          aria-current={selected ? "true" : undefined}
          data-selected={selected || undefined}
          className={cn(INFO_ROW, "provider-item-row h-7.5")}
          onClick={opens === "account" ? onOpenAccount : onOpenSignIn}
        >
          {lead}
          {valueText}
          <ChevronRight className="provider-item-end info-chevron size-3.5 shrink-0" aria-hidden="true" />
        </button>
      ) : jobRunning ? (
        <div data-selected={selected || undefined} className={cn(INFO_ROW, "flex-wrap items-center gap-x-3 gap-y-1 py-1")}>
          <span className="flex min-w-0 grow basis-56 items-center gap-2">
            <span aria-hidden="true" data-tone={tone} className={cn("size-2 shrink-0 rounded-full", DOT_CLASS[tone])} />
            <span title={item.label} className="max-w-40 shrink-0 truncate text-minor text-foreground">
              {item.label}
            </span>
            <span
              title={job.progressLine ?? (job.kind === "update" ? "Updating…" : "Installing…")}
              className="ml-auto flex min-w-0 items-center gap-1.5 text-minor text-muted-foreground"
            >
              <Loader2 className="size-3.5 shrink-0" aria-hidden="true" />
              <StatusShimmer className="min-w-0 truncate" text={job.progressLine ?? (job.kind === "update" ? "Updating…" : "Installing…")} />
            </span>
          </span>
          <span className="info-actions ml-auto shrink-0">
            {hasLog && (
              <InfoAction aria-label={`${logOpen ? "Hide log" : "Show log"} for ${item.label}`} aria-expanded={logOpen} onClick={() => setLogOpen((v) => !v)}>
                {logOpen ? "Hide log" : "Show log"}
              </InfoAction>
            )}
            <InfoAction aria-label={`Cancel ${item.label}`} disabled={busyKey === `cancel-job:${item.vendor}`} onClick={() => onCancelJob(job.jobId)}>
              Cancel
            </InfoAction>
          </span>
        </div>
      ) : (
        <div data-selected={selected || undefined} className={cn(INFO_ROW, "provider-item-row h-7.5")}>
          {lead}
          {valueText}
          <span className="provider-item-end info-actions shrink-0">
            {hasLog && (
              <InfoAction aria-label={`${logOpen ? "Hide log" : "Show log"} for ${item.label}`} aria-expanded={logOpen} onClick={() => setLogOpen((v) => !v)}>
                {logOpen ? "Hide log" : "Show log"}
              </InfoAction>
            )}
            {!item.installed && (
              <InfoAction
                aria-label={`${jobFailed ? "Retry" : "Install"} ${item.label}`}
                disabled={!item.canInstall || busyKey === `install:${item.vendor}`}
                onClick={onInstall}
              >
                {busyKey === `install:${item.vendor}` && <Loader2 className="size-3.5" aria-hidden="true" />}
                {jobFailed ? "Retry" : "Install"}
              </InfoAction>
            )}
          </span>
        </div>
      )}
      {opens !== null && jobFailed && (hasLog || job?.kind === "update") && (
        <div className="info-actions pb-1">
          {hasLog && (
            <InfoAction aria-label={`${logOpen ? "Hide log" : "Show log"} for ${item.label}`} aria-expanded={logOpen} onClick={() => setLogOpen((v) => !v)}>
              {logOpen ? "Hide log" : "Show log"}
            </InfoAction>
          )}
          {job?.kind === "update" && (
            <InfoAction aria-label={`Retry ${item.label}`} disabled={busyKey === `update:${item.vendor}`} onClick={onUpdate}>
              Retry
            </InfoAction>
          )}
        </div>
      )}
      {combinedError !== null && <RowError error={combinedError} />}
      <JobLogDisclosure job={job} open={logOpen} />
    </div>
  );
}

export function ProvidersListSection({
  model,
  selectedVendor,
  registerRowButton,
  onSelectDevice,
  onOpenSignIn,
  onOpenAccount,
}: {
  model: ProvidersSettingModel;
  selectedVendor: AgentVendor | null;
  registerRowButton?: (vendor: AgentVendor, el: HTMLButtonElement | null) => void;
  onSelectDevice?: (deviceKey: DeviceKey) => void;
  onOpenSignIn: (vendor: AgentVendor) => void;
  onOpenAccount: (vendor: AgentVendor) => void;
}) {
  const readyCount = model.status ? model.status.providers.filter((p) => p.availability === "available").length : null;
  return (
    <>
      {model.selectableComputers.length >= 2 && (
        <SettingsGroup label="Computer">
          <SettingsRow label="Computer">
            {(id) => (
              <Select value={model.deviceKey} onValueChange={(next) => (onSelectDevice ?? model.selectDevice)(next)}>
                <SelectTrigger id={id} aria-label="Computer" variant="plain">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {model.selectableComputers.map((d) => (
                    <SelectItem key={d.key} value={d.key}>
                      {d.info.self ? "This computer" : d.info.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
          </SettingsRow>
        </SettingsGroup>
      )}

      <GitEnvironmentGroup model={model} />

      <SettingsGroup
        title="Providers"
        action={
          <span className="info-actions">
            {readyCount !== null && <span className="tabular-nums">{`${readyCount} ready`}</span>}
            <InfoAction disabled={model.loading || model.refreshing} onClick={() => void model.refresh()}>
              {model.refreshing && <Loader2 className="size-3.5" aria-hidden="true" />}
              Refresh
            </InfoAction>
          </span>
        }
      >
        {model.loading && !model.status ? (
          <div className="flex items-center justify-center gap-2 py-6 text-minor text-muted-foreground">
            <Loader2 className="size-3.5" aria-hidden="true" />
            Loading…
          </div>
        ) : model.loadError ? (
          <RowError error={model.loadError} />
        ) : (
          model.status?.providers.map((item) => (
            <ProviderItemRow
              key={item.vendor}
              item={item}
              selected={selectedVendor === item.vendor}
              rowError={model.rowErrors[item.vendor]}
              busyKey={model.busyKey}
              buttonRef={registerRowButton ? (el) => registerRowButton(item.vendor, el) : undefined}
              onInstall={() => void model.install(item.vendor)}
              onUpdate={() => void model.update(item.vendor)}
              onCancelJob={(jobId) => void model.cancelJob(item.vendor, { jobId })}
              onOpenSignIn={() => onOpenSignIn(item.vendor)}
              onOpenAccount={() => onOpenAccount(item.vendor)}
            />
          ))
        )}
      </SettingsGroup>
    </>
  );
}

type ActiveDetail =
  | { kind: "account"; id: number; item: ProviderStatusItem }
  | { kind: "signin"; id: number; item: ProviderStatusItem; returnToAccount: boolean }
  | { kind: "vendor-sync" };

function detailLabelsOf(detail: ActiveDetail): {
  ariaLabel: string;
  splitTitle: string;
  splitBackLabel: string | null;
  drillBackLabel: string;
  drillTitle: string;
} {
  if (detail.kind === "vendor-sync") {
    return {
      ariaLabel: "Vendor sync",
      splitTitle: "Vendor sync",
      splitBackLabel: null,
      drillBackLabel: "Providers",
      drillTitle: "Vendor sync",
    };
  }
  if (detail.kind === "account") {
    return {
      ariaLabel: detail.item.label,
      splitTitle: detail.item.label,
      splitBackLabel: null,
      drillBackLabel: "Providers",
      drillTitle: detail.item.label,
    };
  }
  const isMultiTargetAdd = detail.returnToAccount && extractProviderAuthTargets(detail.item.authMethods) !== null;
  if (isMultiTargetAdd) {
    return {
      ariaLabel: `Add to ${detail.item.label}`,
      splitTitle: "Add",
      splitBackLabel: detail.item.label,
      drillBackLabel: detail.item.label,
      drillTitle: "Add",
    };
  }
  return {
    ariaLabel: `Sign in to ${detail.item.label}`,
    splitTitle: detail.returnToAccount ? "Sign in" : `Sign in to ${detail.item.label}`,
    splitBackLabel: detail.returnToAccount ? detail.item.label : null,
    drillBackLabel: detail.returnToAccount ? detail.item.label : "Providers",
    drillTitle: detail.returnToAccount ? "Sign in" : `Sign in to ${detail.item.label}`,
  };
}

function DesktopProvidersHeader({
  drillBackLabel,
  drillTitle,
  action,
  onDrillBack,
  onClose,
}: {
  drillBackLabel: string | null;
  drillTitle: string | null;
  action?: ReactNode;
  onDrillBack: () => void;
  onClose?: () => void;
}) {
  const drilled = drillBackLabel !== null && drillTitle !== null;
  return (
    <header
      data-window-drag
      className={cn("providers-header flex h-11 shrink-0 items-center gap-2 border-b border-border pr-3", drilled ? "pl-2" : "pl-5 max-[719px]:pl-4")}
    >
      {drilled ? (
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <button
            type="button"
            data-no-drag
            aria-label={drillBackLabel}
            title={drillBackLabel}
            className="info-action touch-target inline-flex min-w-0 max-w-44 shrink items-center gap-1.5 px-1.5 py-1"
            onClick={onDrillBack}
          >
            <ArrowLeft className="size-3.5 shrink-0" aria-hidden="true" />
            <span className="providers-header-crumb truncate">{drillBackLabel}</span>
          </button>
          <span aria-hidden="true" className="providers-header-crumb shrink-0 text-minor text-muted-foreground/50">
            /
          </span>
          <h2
            title={drillTitle}
            className={cn(
              "text-title font-semibold",
              drillBackLabel !== "Providers" ? "shrink-0 whitespace-nowrap" : "min-w-0 flex-1 truncate",
            )}
          >
            {drillTitle}
          </h2>
        </div>
      ) : (
        <h2 className="min-w-0 flex-1 truncate text-title font-semibold">Providers</h2>
      )}
      {action}
      {onClose !== undefined && (
        <Button type="button" data-no-drag variant="ghost" size="icon-sm" className="size-7 shrink-0" aria-label="Close" onClick={onClose}>
          <X aria-hidden="true" />
        </Button>
      )}
    </header>
  );
}

function MobileProvidersHeader({
  backLabel,
  title,
  drilled,
  preserveTitle = false,
  action,
  onBack,
}: {
  backLabel: string;
  title: string;
  drilled: boolean;
  preserveTitle?: boolean;
  action?: ReactNode;
  onBack?: () => void;
}) {
  if (!drilled) {
    return (
      <header className="grid h-14 shrink-0 grid-cols-[minmax(0,1fr)_minmax(0,auto)_minmax(0,1fr)] items-center gap-1 border-b border-border px-2">
        <div className="min-w-0 max-w-full justify-self-start">
          <Button
            type="button"
            variant="ghost"
            title={backLabel}
            className="min-w-0 max-w-full gap-0.5 px-1.5 text-body font-normal"
            onClick={onBack ?? (() => {})}
          >
            <ChevronLeft className="size-pixel-sm shrink-0" aria-hidden="true" />
            <span className="truncate">{backLabel}</span>
          </Button>
        </div>
        <h1 title={title} className="min-w-0 truncate text-center text-title font-semibold">
          {title}
        </h1>
        <div aria-hidden="true" />
      </header>
    );
  }
  return (
    <header className="flex h-14 min-w-0 shrink-0 items-center gap-1.5 border-b border-border pr-4 pl-2">
      <Button
        type="button"
        variant="ghost"
        title={backLabel}
        className={cn(
          "min-w-0 shrink gap-0.5 px-1.5 text-body font-normal text-muted-foreground hover:text-foreground",
          !preserveTitle && "max-w-[44%]",
        )}
        onClick={onBack ?? (() => {})}
      >
        <ChevronLeft className="size-pixel-sm shrink-0" aria-hidden="true" />
        <span className="truncate">{backLabel}</span>
      </Button>
      <h1
        title={title}
        className={cn(
          "min-w-0 truncate text-title font-semibold",
          preserveTitle ? "shrink-0 whitespace-nowrap" : "flex-1",
        )}
      >
        {title}
      </h1>
      {action !== undefined && <span className="ml-auto shrink-0">{action}</span>}
    </header>
  );
}

function SplitDetailHeader({
  title,
  backLabel,
  action,
  onBack,
  onDone,
}: {
  title: string;
  backLabel: string | null;
  action?: ReactNode;
  onBack: () => void;
  onDone: () => void;
}) {
  return (
    <header className={cn("flex h-11 shrink-0 items-center justify-between gap-2 border-b border-[#efeae2] pr-4", backLabel ? "pl-3" : "pl-5")}>
      <div className="flex min-w-0 flex-1 items-center gap-2">
        {backLabel !== null && (
          <>
            <button
              type="button"
              title={backLabel}
              className="info-action touch-target inline-flex min-w-0 max-w-40 shrink items-center gap-1.5 px-2 py-1"
              onClick={onBack}
            >
              <ArrowLeft className="size-3.5 shrink-0" aria-hidden="true" />
              <span className="truncate">{backLabel}</span>
            </button>
            <span aria-hidden="true" className="shrink-0 text-minor text-muted-foreground/50">
              /
            </span>
          </>
        )}
        <h3
          title={title}
          className={cn(
            "text-minor font-semibold text-foreground",
            backLabel !== null ? "shrink-0 whitespace-nowrap" : "min-w-0 truncate",
          )}
        >
          {title}
        </h3>
      </div>
      <div className="flex shrink-0 items-center gap-4">
        {action}
        <InfoAction className="shrink-0" onClick={onDone}>
          Done
        </InfoAction>
      </div>
    </header>
  );
}

export interface ProvidersHostSession {
  isMounted: () => boolean;
  registerCancel: (cancel: (() => void) | null) => void;
}

function useOwnedAuthCancellation(
  inSignIn: boolean,
  sheetItem: ProviderStatusItem | undefined,
  deviceKey: string,
  cancelAuth: ProvidersSettingModel["cancelAuth"],
  session?: ProvidersHostSession,
): () => void {
  const activeRef = useRef<{ vendor: AgentVendor; flowId: string; cancel: ProvidersSettingModel["cancelAuth"] } | null>(null);
  const prevDeviceKeyRef = useRef(deviceKey);

  const cancel = useCallback(() => {
    const active = activeRef.current;
    if (active === null) return;
    activeRef.current = null;
    void active.cancel(active.vendor, { flowId: active.flowId }).catch(() => null);
  }, []);

  const flow = sheetItem?.authFlow;
  const flowId = inSignIn && flow && isProviderAuthFlowActive(flow.phase) && !flow.ownedByOtherClient ? flow.flowId : null;
  const vendor = flowId !== null && sheetItem !== undefined ? sheetItem.vendor : null;

  useEffect(() => {
    session?.registerCancel(cancel);
  }, [cancel, session]);

  useEffect(() => {
    if (prevDeviceKeyRef.current !== deviceKey) {
      prevDeviceKeyRef.current = deviceKey;
      cancel();
    }
    activeRef.current = vendor !== null && flowId !== null ? { vendor, flowId, cancel: cancelAuth } : null;
  }, [cancel, cancelAuth, deviceKey, flowId, vendor]);

  return cancel;
}

const readElementWidth = (el: HTMLElement | null): number => {
  if (el === null) return 0;
  const rectWidth = el.getBoundingClientRect().width;
  return rectWidth > 0 ? rectWidth : el.clientWidth;
};

function useProvidersSheetSplit(sheetRef: RefObject<HTMLDivElement | null>, mobile: boolean): boolean {
  const remPx = useRootRemPx();
  const remPxRef = useRef(remPx);
  remPxRef.current = remPx;
  const widthRef = useRef(0);
  const [fits, setFits] = useState(true);

  useLayoutEffect(() => {
    if (mobile) return;
    const el = sheetRef.current;
    if (el === null) return;
    const sync = (measured?: number) => {
      const nextWidth = measured !== undefined && measured > 0 ? measured : readElementWidth(el);
      if (nextWidth <= 0) return;
      widthRef.current = nextWidth;
      setFits(providersSheetFitsSplit(nextWidth, remPxRef.current));
    };
    sync();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      sync(entries[0]?.contentRect.width);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [mobile, sheetRef]);

  useLayoutEffect(() => {
    if (mobile) return;
    const liveWidth = readElementWidth(sheetRef.current);
    const effectiveWidth = liveWidth > 0 ? liveWidth : widthRef.current;
    if (effectiveWidth <= 0) return;
    widthRef.current = effectiveWidth;
    setFits(providersSheetFitsSplit(effectiveWidth, remPx));
  }, [mobile, remPx, sheetRef]);

  return !mobile && fits;
}

function ProvidersDetailPane({
  activeDetail,
  labels,
  split,
  mobile,
  model,
  vendor,
  isSignInActive,
  onStepBack,
  onCloseDetail,
  onCompleteSignIn,
  onSwitchAccount,
  onCompleteAccountClose,
  onRegisterEscape,
}: {
  activeDetail: ActiveDetail;
  labels: ReturnType<typeof detailLabelsOf>;
  split: boolean;
  mobile: boolean;
  model: ProvidersSettingModel;
  vendor: VendorSyncModel;
  isSignInActive: (target: ProviderSheetTarget) => boolean;
  onStepBack: () => void;
  onCloseDetail: () => void;
  onCompleteSignIn: (target: ProviderSheetTarget, returnToAccount: boolean) => void;
  onSwitchAccount: (target: ProviderSheetTarget) => void;
  onCompleteAccountClose: (target: ProviderSheetTarget) => void;
  onRegisterEscape: (handler: (() => boolean) | null) => void;
}) {
  return (
    <section
      aria-label={labels.ariaLabel}
      data-providers-detail={activeDetail.kind}
      className={cn(
        "flex min-h-0 min-w-0 flex-col overflow-hidden bg-background",
        split ? "providers-split-detail shrink-0 border-l border-[#efeae2]" : "flex-1",
      )}
    >
      {split && (
        <SplitDetailHeader
          title={labels.splitTitle}
          backLabel={labels.splitBackLabel}
          action={activeDetail.kind === "vendor-sync" ? <VendorSyncRescanAction vendor={vendor} /> : undefined}
          onBack={onStepBack}
          onDone={onCloseDetail}
        />
      )}
      <div
        className={cn(
          "min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-y-contain",
          mobile
            ? cn("px-4 pt-2", activeDetail.kind === "vendor-sync" ? "pb-6" : "pb-[calc(var(--bottom-inset)+2rem)]")
            : "dialog-body-fade px-5 pt-2 pb-6 max-[719px]:px-4",
        )}
      >
        <div className={cn("info-list grid grid-cols-1 content-start", !split && !mobile && "mx-auto max-w-160")}>
          {activeDetail.kind === "vendor-sync" ? (
            <VendorSyncDetailBody vendor={vendor} />
          ) : activeDetail.kind === "signin" ? (
            <ProviderSignInBody
              key={activeDetail.id}
              item={activeDetail.item}
              model={model}
              mobile={mobile}
              isActive={() =>
                isSignInActive({ id: activeDetail.id, deviceKey: model.deviceKey, vendor: activeDetail.item.vendor, mode: "signin" })
              }
              onDone={() =>
                onCompleteSignIn({ id: activeDetail.id, deviceKey: model.deviceKey, vendor: activeDetail.item.vendor }, activeDetail.returnToAccount)
              }
            />
          ) : (
            <ProviderAccountBody
              key={activeDetail.id}
              item={activeDetail.item}
              model={model}
              onSwitchAccount={() =>
                onSwitchAccount({ id: activeDetail.id, deviceKey: model.deviceKey, vendor: activeDetail.item.vendor, mode: "account" })
              }
              onClose={() => onCompleteAccountClose({ id: activeDetail.id, deviceKey: model.deviceKey, vendor: activeDetail.item.vendor })}
              onRegisterEscape={onRegisterEscape}
            />
          )}
        </div>
      </div>
      {activeDetail.kind === "vendor-sync" && (
        <VendorSyncDetailFooter vendor={vendor} mobile={mobile} onRegisterEscape={onRegisterEscape} />
      )}
    </section>
  );
}

function useProvidersKeyboardAndReset({
  activeDetail,
  mobile,
  childEscapeRef,
  stepBack,
  closeDetail,
}: {
  activeDetail: ActiveDetail | null;
  mobile: boolean;
  childEscapeRef: RefObject<(() => boolean) | null>;
  stepBack: (restoreFocus?: boolean) => void;
  closeDetail: (restoreFocus?: boolean) => void;
}) {
  useEffect(() => {
    const handleEscape = (): boolean => {
      if (childEscapeRef.current?.()) return true;
      if (activeDetail === null) return false;
      stepBack(true);
      return true;
    };
    const onSettingsEscape = (event: Event) => {
      if (handleEscape()) event.preventDefault();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (!mobile || event.key !== "Escape") return;
      if (document.querySelector('[data-slot="select-content"], [data-slot="popover-content"]')) return;
      if (handleEscape()) event.preventDefault();
    };
    const onProvidersReset = () => {
      closeDetail(false);
    };
    document.addEventListener("settings-escape", onSettingsEscape);
    document.addEventListener("settings-providers-reset", onProvidersReset);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("settings-escape", onSettingsEscape);
      document.removeEventListener("settings-providers-reset", onProvidersReset);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [activeDetail, childEscapeRef, closeDetail, mobile, stepBack]);
}

export function ProvidersSettings({
  mobile,
  model,
  vendor,
  sheet: externalSheet,
  session,
  onBack,
  onClose,
}: {
  mobile: boolean;
  model: ProvidersSettingModel;
  vendor: VendorSyncModel;
  sheet?: ProviderSheetApi;
  session?: ProvidersHostSession;
  onBack?: () => void;
  onClose?: () => void;
}) {
  const sheetRef = useRef<HTMLDivElement | null>(null);
  const split = useProvidersSheetSplit(sheetRef, mobile);
  const localSheet = useProviderSheet();
  const { sheet, getCurrent: getCurrentSheet, open, close, setMode } = externalSheet ?? localSheet;
  const deviceKeyRef = useRef<DeviceKey>(model.deviceKey);
  deviceKeyRef.current = model.deviceKey;
  const childEscapeRef = useRef<(() => boolean) | null>(null);
  const rowButtonsRef = useRef(new Map<AgentVendor, HTMLButtonElement>());
  const syncTriggerRef = useRef<HTMLButtonElement | null>(null);
  const lastTriggerRef = useRef<{ kind: "provider"; vendor: AgentVendor } | { kind: "vendor-sync" } | null>(null);
  const pendingRestoreFocusRef = useRef(false);
  const prevPreviewRef = useRef(vendor.preview);

  const registerRowButton = useCallback((v: AgentVendor, el: HTMLButtonElement | null) => {
    if (el === null) rowButtonsRef.current.delete(v);
    else rowButtonsRef.current.set(v, el);
  }, []);

  const sheetItem =
    sheet !== null && sheet.deviceKey === model.deviceKey
      ? model.status?.providers.find((provider) => provider.vendor === sheet.vendor)
      : undefined;

  const cancelActiveSignInIfOwned = useOwnedAuthCancellation(
    sheet?.mode === "signin",
    sheetItem,
    model.deviceKey,
    model.cancelAuth,
    session,
  );

  useEffect(() => {
    const current = getCurrentSheet();
    if (current !== null && current.deviceKey !== model.deviceKey) {
      close(current);
    }
  }, [close, getCurrentSheet, model.deviceKey]);

  // Open Vendor sync detail automatically when a new scan preview arrives (including across a viewport resize).
  useEffect(() => {
    if (vendor.preview !== null && vendor.preview !== prevPreviewRef.current) {
      cancelActiveSignInIfOwned();
      close();
      lastTriggerRef.current = { kind: "vendor-sync" };
    }
    prevPreviewRef.current = vendor.preview;
  }, [cancelActiveSignInIfOwned, close, vendor.preview]);

  const activeDetail = useMemo<ActiveDetail | null>(
    () =>
      sheet !== null && sheetItem !== undefined
        ? sheet.mode === "signin"
          ? { kind: "signin", id: sheet.id, item: sheetItem, returnToAccount: sheet.returnToAccount }
          : { kind: "account", id: sheet.id, item: sheetItem }
        : vendor.preview !== null
          ? { kind: "vendor-sync" }
          : null,
    [sheet, sheetItem, vendor.preview],
  );

  useEffect(() => {
    if (activeDetail !== null || !pendingRestoreFocusRef.current) return;
    pendingRestoreFocusRef.current = false;
    const target = lastTriggerRef.current;
    if (target === null) return;
    const el = target.kind === "vendor-sync" ? syncTriggerRef.current : rowButtonsRef.current.get(target.vendor) ?? null;
    if (el?.isConnected) el.focus();
  }, [activeDetail]);

  const closeDetail = useCallback(
    (restoreFocus = false) => {
      if (activeDetail === null) return;
      if (activeDetail.kind === "vendor-sync") {
        if (vendor.applying) return;
        lastTriggerRef.current = { kind: "vendor-sync" };
        pendingRestoreFocusRef.current = restoreFocus;
        vendor.closePreview();
      } else {
        cancelActiveSignInIfOwned();
        lastTriggerRef.current = { kind: "provider", vendor: activeDetail.item.vendor };
        pendingRestoreFocusRef.current = restoreFocus;
        close();
      }
    },
    [activeDetail, cancelActiveSignInIfOwned, close, vendor],
  );

  const stepBack = useCallback(
    (restoreFocus = false) => {
      if (activeDetail === null) return;
      if (activeDetail.kind === "signin" && activeDetail.returnToAccount) {
        cancelActiveSignInIfOwned();
        setMode("account", false, {
          id: activeDetail.id,
          deviceKey: model.deviceKey,
          vendor: activeDetail.item.vendor,
          mode: "signin",
        });
        return;
      }
      closeDetail(restoreFocus);
    },
    [activeDetail, cancelActiveSignInIfOwned, closeDetail, model.deviceKey, setMode],
  );

  const handleSelectDevice = useCallback(
    (nextDeviceKey: DeviceKey) => {
      if (nextDeviceKey !== deviceKeyRef.current) {
        cancelActiveSignInIfOwned();
        close();
        deviceKeyRef.current = nextDeviceKey;
      }
      model.selectDevice(nextDeviceKey);
    },
    [cancelActiveSignInIfOwned, close, model],
  );

  const openProvider = (targetVendor: AgentVendor, mode: "account" | "signin") => {
    if (activeDetail?.kind === "vendor-sync" && vendor.applying) return;
    const current = getCurrentSheet();
    if (current?.vendor === targetVendor && current.deviceKey === model.deviceKey && current.mode === mode) return;
    if (current?.mode === "signin" && (current.vendor !== targetVendor || mode !== "signin")) {
      cancelActiveSignInIfOwned();
    }
    if (vendor.preview !== null && !vendor.applying) vendor.closePreview();
    lastTriggerRef.current = { kind: "provider", vendor: targetVendor };
    open(
      mode === "account"
        ? { mode: "account", vendor: targetVendor, deviceKey: model.deviceKey }
        : { mode: "signin", vendor: targetVendor, deviceKey: model.deviceKey, returnToAccount: false },
    );
  };

  const handleVendorSyncTrigger = () => {
    lastTriggerRef.current = { kind: "vendor-sync" };
    vendor.previewVendorSync();
  };

  const handleCloseSettings = onClose
    ? () => {
        cancelActiveSignInIfOwned();
        close();
        onClose();
      }
    : undefined;

  const registerChildEscape = useCallback((handler: (() => boolean) | null) => {
    childEscapeRef.current = handler;
  }, []);

  useProvidersKeyboardAndReset({ activeDetail, mobile, childEscapeRef, stepBack, closeDetail });

  const completeSignIn = useCallback(
    (target: ProviderSheetTarget, returnToAccount: boolean) => {
      if (session !== undefined && !session.isMounted()) return;
      if (deviceKeyRef.current !== target.deviceKey) return;
      const expected: ProviderSheetTarget = { ...target, mode: "signin" };
      if (!matchesProviderSheet(getCurrentSheet(), expected)) return;
      if (returnToAccount) {
        setMode("account", false, expected);
        return;
      }
      pendingRestoreFocusRef.current = true;
      close(expected);
    },
    [close, getCurrentSheet, session, setMode],
  );

  const completeAccountClose = useCallback(
    (target: ProviderSheetTarget) => {
      if (session !== undefined && !session.isMounted()) return;
      if (deviceKeyRef.current !== target.deviceKey) return;
      const expected: ProviderSheetTarget = { ...target, mode: "account" };
      if (!matchesProviderSheet(getCurrentSheet(), expected)) return;
      pendingRestoreFocusRef.current = true;
      close(expected);
    },
    [close, getCurrentSheet, session],
  );

  const drillActive = !split && activeDetail !== null;
  const labels = activeDetail !== null ? detailLabelsOf(activeDetail) : null;
  const selectedVendor = split && activeDetail !== null && activeDetail.kind !== "vendor-sync" ? activeDetail.item.vendor : null;
  const syncSelected = split && activeDetail?.kind === "vendor-sync";

  return (
    <div
      ref={sheetRef}
      data-providers-sheet
      data-layout={mobile ? "mobile" : split ? "split" : "drill"}
      data-split-open={split && activeDetail !== null ? "true" : undefined}
      className={cn(
        "flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden",
        mobile && "h-full w-full bg-background pt-[var(--safe-top)]",
      )}
    >
      {mobile ? (
        <MobileProvidersHeader
          backLabel={drillActive && labels ? labels.drillBackLabel : "Settings"}
          title={drillActive && labels ? labels.drillTitle : "Providers"}
          drilled={drillActive}
          preserveTitle={activeDetail?.kind === "signin" && activeDetail.returnToAccount}
          action={drillActive && activeDetail?.kind === "vendor-sync" ? <VendorSyncRescanAction vendor={vendor} /> : undefined}
          onBack={drillActive ? () => stepBack(true) : onBack}
        />
      ) : (
        <DesktopProvidersHeader
          drillBackLabel={drillActive && labels ? labels.drillBackLabel : null}
          drillTitle={drillActive && labels ? labels.drillTitle : null}
          action={drillActive && activeDetail?.kind === "vendor-sync" ? <VendorSyncRescanAction vendor={vendor} noDrag /> : undefined}
          onDrillBack={() => stepBack(true)}
          onClose={handleCloseSettings}
        />
      )}

      <div role={mobile ? "main" : undefined} className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
        <div
          className={cn(
            "providers-master min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-y-contain",
            mobile ? "px-4 pt-2 pb-[calc(var(--bottom-inset)+2rem)]" : "dialog-body-fade px-5 pt-2 pb-6 max-[719px]:px-4",
            drillActive && "hidden",
          )}
        >
          <div className={cn("info-list grid grid-cols-1 content-start", !mobile && "mx-auto max-w-160")}>
            <ProvidersListSection
              model={model}
              selectedVendor={selectedVendor}
              registerRowButton={registerRowButton}
              onSelectDevice={handleSelectDevice}
              onOpenSignIn={(v) => openProvider(v, "signin")}
              onOpenAccount={(v) => openProvider(v, "account")}
            />
            {!mobile && (
              <VendorSyncRow
                vendor={vendor}
                selected={syncSelected}
                triggerRef={syncTriggerRef}
                onTrigger={handleVendorSyncTrigger}
              />
            )}
          </div>
        </div>

        {activeDetail !== null && labels !== null && (
          <ProvidersDetailPane
            activeDetail={activeDetail}
            labels={labels}
            split={split}
            mobile={mobile}
            model={model}
            vendor={vendor}
            isSignInActive={(target) =>
              (session?.isMounted() ?? true) &&
              deviceKeyRef.current === target.deviceKey &&
              matchesProviderSheet(getCurrentSheet(), target)
            }
            onStepBack={() => stepBack(false)}
            onCloseDetail={() => closeDetail(true)}
            onCompleteSignIn={completeSignIn}
            onSwitchAccount={(target) => setMode("signin", true, target)}
            onCompleteAccountClose={completeAccountClose}
            onRegisterEscape={registerChildEscape}
          />
        )}
      </div>
    </div>
  );
}
