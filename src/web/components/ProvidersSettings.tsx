import { ChevronRight, Loader2 } from "../ui/icons.ts";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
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
  isProviderAuthFlowActive,
  type ProvidersSettingModel,
  type VendorSyncModel,
} from "../settings-model.ts";
import { providersSheetFitsSplit, useRootRemPx } from "../shell-layout.ts";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select.tsx";
import {
  AccountSummaryValue,
  DOT_CLASS,
  JobLogDisclosure,
  isProviderAuthenticated,
  resolveItemTone,
} from "./ProviderDetailPanels.tsx";
import {
  DesktopProvidersHeader,
  MobileProvidersHeader,
  ProvidersDetailPane,
  detailLabelsOf,
  type ActiveDetail,
} from "./ProvidersChrome.tsx";
import { INFO_ROW, InfoAction, RowError, SettingsGroup, SettingsRow } from "./SettingsList.tsx";
import { StatusShimmer } from "./StatusShimmer.tsx";
import { VendorSyncRescanAction, VendorSyncRow } from "./VendorSyncSettings.tsx";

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
        <div className={cn(INFO_ROW, "flex-wrap gap-y-1")}>
          <span className="flex min-w-0 grow basis-56 flex-col">
            <span className="info-label truncate text-foreground">Git</span>
            {running ? (
              <span title={gitJob.progressLine ?? "Installing…"} className="info-detail flex min-w-0 items-center gap-1.5 text-muted-foreground">
                <Loader2 className="size-3.5 shrink-0" aria-hidden="true" />
                <StatusShimmer className="min-w-0 truncate" text={gitJob.progressLine ?? "Installing…"} />
              </span>
            ) : (
              <span className="info-detail flex min-w-0 items-center gap-2 text-muted-foreground">
                <span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-disabled-foreground" />
                Not installed
              </span>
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
  const name = (
    <span className="flex min-w-0 items-baseline gap-2">
      <span title={item.label} className="info-label min-w-0 truncate text-foreground">
        {item.label}
      </span>
      {item.version && !jobRunning && (
        <span title={item.version} className="provider-row-version settings-meta shrink-0 tabular-nums">
          {item.version}
        </span>
      )}
    </span>
  );
  const lead = (
    <span className="provider-item-lead flex min-w-0 flex-1 flex-col">
      {name}
      {value !== null && (
        <span className="info-detail flex min-w-0 items-center gap-2">
          <span aria-hidden="true" data-tone={tone} className={cn("size-2 shrink-0 rounded-full", DOT_CLASS[tone])} />
          <AccountSummaryValue text={value} className="provider-item-val tabular-nums" />
        </span>
      )}
    </span>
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
          className={cn(INFO_ROW, "provider-item-row")}
          onClick={opens === "account" ? onOpenAccount : onOpenSignIn}
        >
          {lead}
          <ChevronRight className="provider-item-end info-chevron size-4 shrink-0" aria-hidden="true" />
        </button>
      ) : jobRunning ? (
        <div data-selected={selected || undefined} className={cn(INFO_ROW, "flex-wrap gap-y-1")}>
          <span className="flex min-w-0 grow basis-56 flex-col">
            {name}
            <span
              title={job.progressLine ?? (job.kind === "update" ? "Updating…" : "Installing…")}
              className="info-detail flex min-w-0 items-center gap-1.5 text-muted-foreground"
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
        <div data-selected={selected || undefined} className={cn(INFO_ROW, "provider-item-row")}>
          {lead}
          <span className="provider-item-end info-actions shrink-0">
            {hasLog && (
              <InfoAction aria-label={`${logOpen ? "Hide log" : "Show log"} for ${item.label}`} aria-expanded={logOpen} onClick={() => setLogOpen((v) => !v)}>
                {logOpen ? "Hide log" : "Show log"}
              </InfoAction>
            )}
            {!item.installed && (
              <InfoAction
                className="info-action-primary"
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

function ProvidersRefresh({ model }: { model: ProvidersSettingModel }) {
  return (
    <InfoAction disabled={model.loading || model.refreshing} onClick={() => void model.refresh()}>
      {model.refreshing && <Loader2 className="size-3.5" aria-hidden="true" />}
      Refresh
    </InfoAction>
  );
}

export function ProvidersListSection({
  model,
  selectedVendor,
  headed = true,
  registerRowButton,
  onSelectDevice,
  onOpenSignIn,
  onOpenAccount,
}: {
  model: ProvidersSettingModel;
  selectedVendor: AgentVendor | null;
  /** False when the page header already names the list and holds its count and Refresh. */
  headed?: boolean;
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
        {...(headed
          ? {
              title: "Providers",
              action: (
                <span className="info-actions">
                  {readyCount !== null && <span className="tabular-nums">{`${readyCount} ready`}</span>}
                  <ProvidersRefresh model={model} />
                </span>
              ),
            }
          : { label: "Providers" })}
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
      lastTriggerRef.current = { kind: "provider", vendor: target.vendor };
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
      lastTriggerRef.current = { kind: "provider", vendor: target.vendor };
      pendingRestoreFocusRef.current = true;
      close(expected);
    },
    [close, getCurrentSheet, session],
  );

  const drillActive = !split && activeDetail !== null;
  const readyCount = model.status ? model.status.providers.filter((p) => p.availability === "available").length : null;
  const labels = activeDetail !== null ? detailLabelsOf(activeDetail) : null;
  const selectedVendor = split && activeDetail !== null && activeDetail.kind !== "vendor-sync" ? activeDetail.item.vendor : null;
  const syncSelected = split && activeDetail?.kind === "vendor-sync";
  const splitOpen = split && activeDetail !== null;
  const detailPane = activeDetail !== null && labels !== null && (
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
      onCloseSettings={splitOpen ? handleCloseSettings : undefined}
      onCompleteSignIn={completeSignIn}
      onSwitchAccount={(target) => setMode("signin", true, target)}
      onCompleteAccountClose={completeAccountClose}
      onRegisterEscape={registerChildEscape}
    />
  );

  return (
    <div
      ref={sheetRef}
      data-providers-sheet
      data-layout={mobile ? "mobile" : split ? "split" : "drill"}
      className={cn("providers-sheet min-h-0 min-w-0 flex-1 overflow-hidden", mobile && "h-full w-full bg-background pt-[var(--safe-top)]")}
    >
      <div className="providers-main flex min-w-0 flex-col">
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
            pageMeta={readyCount !== null && <span className="settings-head-meta">{`${readyCount} of ${model.status?.providers.length ?? 0} ready`}</span>}
            pageAction={<ProvidersRefresh model={model} />}
            action={drillActive && activeDetail?.kind === "vendor-sync" ? <VendorSyncRescanAction vendor={vendor} noDrag /> : undefined}
            onDrillBack={() => stepBack(true)}
            onClose={splitOpen ? undefined : handleCloseSettings}
          />
        )}
      </div>
      {/* One fixed slot for the detail pane in every layout, so crossing the split breakpoint never remounts its drafts. */}
      <div role={mobile ? "main" : undefined} className="providers-body flex min-h-0 min-w-0 overflow-hidden">
        <div
          className={cn(
            "providers-master min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-y-contain",
            mobile ? "px-4 pt-2 pb-[calc(var(--bottom-inset)+2rem)]" : "settings-scroll dialog-body-fade",
            drillActive && "hidden",
          )}
        >
          <div className={cn("info-list grid grid-cols-1 content-start", !mobile && "settings-col")}>
            <ProvidersListSection
              model={model}
              selectedVendor={selectedVendor}
              headed={mobile}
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
        {detailPane}
      </div>
    </div>
  );
}
