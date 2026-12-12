import { ChevronRight, Loader2 } from "../ui/icons.ts";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  isSelectable,
  type ProviderAuthVariant,
  type ProviderJobSnapshot,
  type ProviderStatusItem,
} from "../../shared/index.ts";
import { splitAccountSummaryParts, webErrorText, type ErrorLike } from "../format.ts";
import { cn } from "../lib/utils.ts";
import { NO_AUTOCORRECT, TOUCH_INPUT } from "../mobile/settings/SettingsNavRow.tsx";
import { DRAWER_BUTTON } from "../mobile/settings/SettingsDrawer.tsx";
import {
  defaultProviderAuthMethodId,
  defaultProviderAuthTargetId,
  extractProviderAuthTargets,
  isProviderAuthFlowActive,
  useCopyFeedback,
  visibleAuthMethodsForTarget,
  type CachedProviderItem,
  type ProvidersSettingModel,
} from "../settings-model.ts";
import { Button } from "../ui/button.tsx";
import { Input } from "../ui/input.tsx";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select.tsx";
import { InfoTabs } from "./InfoTabs.tsx";
import { INFO_ROW, InfoAction, RowError, SettingsGroup, SettingsRow } from "./SettingsList.tsx";
import { StatusShimmer } from "./StatusShimmer.tsx";

export function AccountSummaryValue({ text, className }: { text: string; className?: string }) {
  const parts = splitAccountSummaryParts(text);
  const title = parts.join(" ");
  if (parts.length === 1) {
    return (
      <span title={title} className={cn("info-val min-w-0 truncate text-minor", className)}>
        {parts[0]}
      </span>
    );
  }
  return (
    <span title={title} className={cn("info-val flex min-w-0 items-center gap-2 text-minor", className)}>
      <span className="min-w-0 truncate">{parts[0]}</span>
      {parts.slice(1).map((part, index) => (
        <span key={index} className="shrink-0">
          {part}
        </span>
      ))}
    </span>
  );
}

function openExternalBrowserPage(url: string): void {
  try {
    window.open(url, "_blank", "noopener,noreferrer");
  } catch {
  }
}

export type DotTone = "ready" | "caution" | "muted";

export function isProviderAuthenticated(item: ProviderStatusItem): boolean {
  return item.installed && item.availability === "available";
}

export function resolveItemTone(item: ProviderStatusItem): DotTone {
  if (item.job?.phase === "running") return "caution";
  if (!item.installed) return "muted";
  if (isProviderAuthenticated(item)) return "ready";
  return "caution";
}

export const DOT_CLASS: Readonly<Record<DotTone, string>> = {
  ready: "bg-success",
  caution: "bg-caution",
  muted: "bg-disabled-foreground",
};

export function JobLogDisclosure({ job, open }: { job: ProviderJobSnapshot | null; open: boolean }) {
  if (!open || !job || !job.logTail.trim()) return null;
  return (
    <pre
      data-testid="provider-job-log"
      className="mt-2.5 max-h-48 overflow-auto rounded-sm bg-panel p-3 font-mono text-xs leading-relaxed text-foreground whitespace-pre-wrap break-words [overflow-wrap:anywhere]"
    >
      {job.logTail}
    </pre>
  );
}

type CopyFeedback = ReturnType<typeof useCopyFeedback>;

function useAuthMethodSelection(item: ProviderStatusItem, isRemoteTarget: boolean) {
  const targets = useMemo(() => extractProviderAuthTargets(item.authMethods), [item.authMethods]);
  const [targetId, setTargetId] = useState<string | undefined>(() => defaultProviderAuthTargetId(targets));
  const visibleMethods = useMemo(
    () => visibleAuthMethodsForTarget(item.authMethods, targetId),
    [item.authMethods, targetId],
  );
  const [methodId, setMethodId] = useState<string | null>(() => {
    const flow = item.authFlow;
    if (flow && isProviderAuthFlowActive(flow.phase) && visibleMethods.some((m) => m.id === flow.methodId)) {
      return flow.methodId;
    }
    return defaultProviderAuthMethodId(visibleMethods, isRemoteTarget);
  });
  const selectedMethod = useMemo(
    () => visibleMethods.find((m) => m.id === methodId) ?? visibleMethods[0] ?? null,
    [methodId, visibleMethods],
  );
  const [variantId, setVariantId] = useState<string | undefined>(() =>
    selectedMethod?.kind === "browser_oauth" ? selectedMethod.variants?.[0]?.id : undefined,
  );
  useEffect(() => {
    if (selectedMethod?.kind !== "browser_oauth") return;
    const variants = selectedMethod.variants;
    if (variants && variants.length > 0 && !variants.some((v) => v.id === variantId)) {
      setVariantId(variants[0]!.id);
    }
  }, [selectedMethod, variantId]);
  return { targets, targetId, setTargetId, visibleMethods, methodId, setMethodId, selectedMethod, variantId, setVariantId };
}

function useAuthFlowWatcher(item: ProviderStatusItem, model: ProvidersSettingModel, returnToAccount: boolean, onDone: () => void) {
  const watchedFlowIdRef = useRef<string | null>(
    item.authFlow &&
      isProviderAuthFlowActive(item.authFlow.phase) &&
      !item.authFlow.ownedByOtherClient &&
      !model.isAuthFlowCancelled(item.vendor, item.authFlow.flowId)
      ? item.authFlow.flowId
      : null,
  );
  const observe = useCallback((current: CachedProviderItem) => {
    const { vendor, authFlow: flow } = current;
    const watched = watchedFlowIdRef.current;
    if (watched && model.isAuthFlowCancelled(vendor, watched)) {
      watchedFlowIdRef.current = null;
      return;
    }
    if (flow?.phase === "verifying" || flow?.phase === "failed" || flow?.phase === "expired") return;
    const owned = flow !== null && !flow.ownedByOtherClient && watched === flow.flowId;
    // A late action from a closed sheet can update the row, but cannot finish a reopened sheet.
    if (!returnToAccount && isProviderAuthenticated(current) && (owned || !current.fromAction)) {
      watchedFlowIdRef.current = null;
      if (owned && (flow.phase === "waiting_browser" || flow.phase === "waiting_device_code")) {
        void model.cancelAuth(vendor, { flowId: flow.flowId, onlyIfWaiting: true }).catch(() => null);
      }
      onDone();
      return;
    }
    if (!owned) return;
    if (flow.phase === "succeeded") {
      onDone();
      return;
    }
    if (flow.phase === "waiting_browser" && flow.authorizeUrl && model.claimAuthFlowAutoOpen(vendor, flow.flowId)) {
      openExternalBrowserPage(flow.authorizeUrl);
    }
  }, [model, onDone, returnToAccount]);
  useEffect(() => observe(item), [item, observe]);
  return { watchedFlowIdRef, observe };
}

type SignInMethod = NonNullable<ReturnType<typeof useAuthMethodSelection>["selectedMethod"]>;
type SignInFlow = NonNullable<ProviderStatusItem["authFlow"]>;

function flowStateFor(item: ProviderStatusItem, method: SignInMethod | null) {
  const flow = method !== null && item.authFlow?.methodId === method.id ? item.authFlow : null;
  const activeFlow = flow !== null && isProviderAuthFlowActive(flow.phase) ? flow : null;
  const terminalFlowError = flow !== null && (flow.phase === "failed" || flow.phase === "expired") && flow.error ? flow.error : null;
  return { activeFlow, terminalFlowError };
}

interface SignInPanelProps {
  mobile: boolean;
  submitting: boolean;
  error: ErrorLike | null;
  activeFlow: SignInFlow | null;
  onCancelFlow: () => void;
  onStart: () => void;
}

function AuthTargetPicker({
  targets,
  value,
  disabled,
  onChange,
}: {
  targets: NonNullable<ReturnType<typeof extractProviderAuthTargets>>;
  value: string | undefined;
  disabled: boolean;
  onChange: (targetId: string) => void;
}) {
  return (
    <SettingsGroup label="Model provider">
      <SettingsRow label="Model provider">
        {(id) => (
          <Select value={value} disabled={disabled} onValueChange={onChange}>
            <SelectTrigger id={id} aria-label="Model provider" variant="plain">
              <SelectValue />
            </SelectTrigger>
            <SelectContent align="end">
              {targets.map((t) => (
                <SelectItem key={t.id} value={t.id}>
                  {t.configured ? `${t.label} (Configured)` : t.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
      </SettingsRow>
    </SettingsGroup>
  );
}

function AccountTypePicker({
  variants,
  value,
  disabled,
  onChange,
}: {
  variants: readonly ProviderAuthVariant[];
  value: string;
  disabled: boolean;
  onChange: (variantId: string) => void;
}) {
  return (
    <SettingsRow label="Account type">
      {(id) => (
        <Select value={value} disabled={disabled} onValueChange={onChange}>
          <SelectTrigger id={id} aria-label="Account type" variant="plain">
            <SelectValue />
          </SelectTrigger>
          <SelectContent align="end">
            {variants.map((v) => (
              <SelectItem key={v.id} value={v.id}>
                {v.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      )}
    </SettingsRow>
  );
}

function SubmitLabel({ submitting, children }: { submitting: boolean; children: ReactNode }) {
  return (
    <>
      {submitting && <Loader2 aria-hidden="true" />}
      {children}
    </>
  );
}

/** One sign-in step's rows share a card, each starting on the card's left keyline. */
function FlowCard({ children }: { children: ReactNode }) {
  return <SettingsGroup>{children}</SettingsGroup>;
}

function FlowRow({ className, children }: { className?: string; children: ReactNode }) {
  return <div data-slot="settings-row" className={cn(INFO_ROW, "flex-wrap gap-x-3 gap-y-2 py-2", className)}>{children}</div>;
}

function FlowButton({
  mobile,
  type = "button",
  disabled,
  submitting = false,
  onClick,
  children,
}: {
  mobile: boolean;
  type?: "button" | "submit";
  disabled?: boolean;
  submitting?: boolean;
  onClick?: () => void;
  children: ReactNode;
}) {
  return (
    <Button type={type} size={mobile ? "default" : "sm"} className={mobile ? DRAWER_BUTTON : "shrink-0"} disabled={disabled} onClick={onClick}>
      <SubmitLabel submitting={submitting}>{children}</SubmitLabel>
    </Button>
  );
}

function InlineForm({
  mobile,
  submitting,
  error,
  input,
  submitLabel,
  canSubmit,
  onSubmit,
}: {
  mobile: boolean;
  submitting: boolean;
  error: ErrorLike | null;
  input: ReactNode;
  submitLabel: string;
  canSubmit: boolean;
  onSubmit: (e: React.FormEvent) => void;
}) {
  return (
    <>
      <form data-slot="settings-row" className={cn(INFO_ROW, "flex-wrap gap-x-3 gap-y-2 py-2")} onSubmit={onSubmit}>
        {input}
        <FlowButton mobile={mobile} type="submit" submitting={submitting} disabled={!canSubmit || submitting}>
          {submitLabel}
        </FlowButton>
      </form>
      {error !== null && <RowError error={error} />}
    </>
  );
}

const FLOW_INPUT = "h-8 min-w-0 flex-1 basis-40 text-minor";

function WaitingRow({ label = "Waiting for browser…", onCancelFlow }: { label?: string; onCancelFlow: () => void }) {
  return (
    <FlowRow className="flex-nowrap justify-between">
      <span className="flex min-w-0 items-center gap-2 text-minor text-muted-foreground">
        <Loader2 className="size-3.5 shrink-0" aria-hidden="true" />
        <StatusShimmer className="min-w-0 truncate" text={label} />
      </span>
      <InfoAction className="shrink-0" onClick={onCancelFlow}>
        Cancel
      </InfoAction>
    </FlowRow>
  );
}

function OtherWindowNotice() {
  return (
    <FlowRow>
      <span className="type-row min-w-0 text-muted-foreground">Sign-in in progress in another window</span>
    </FlowRow>
  );
}

function StartFlow({ panel, label }: { panel: SignInPanelProps; label: string }) {
  return (
    <>
      <FlowRow>
        <FlowButton mobile={panel.mobile} submitting={panel.submitting} disabled={panel.submitting} onClick={panel.onStart}>
          {label}
        </FlowButton>
      </FlowRow>
      {panel.error !== null && <RowError error={panel.error} />}
    </>
  );
}

function ApiKeyForm({
  label,
  placeholder,
  value,
  onChange,
  onSubmit,
  ...panel
}: SignInPanelProps & {
  label: string;
  placeholder: string | undefined;
  value: string;
  onChange: (value: string) => void;
  onSubmit: (e: React.FormEvent) => void;
}) {
  return (
    <InlineForm
      mobile={panel.mobile}
      submitting={panel.submitting}
      error={panel.error}
      submitLabel="Save"
      canSubmit={value.trim() !== ""}
      onSubmit={onSubmit}
      input={
        <Input
          type="password"
          aria-label={label}
          placeholder={placeholder}
          value={value}
          autoFocus={!panel.mobile}
          disabled={panel.submitting}
          {...NO_AUTOCORRECT}
          className={panel.mobile ? TOUCH_INPUT : FLOW_INPUT}
          onChange={(e) => onChange(e.target.value)}
        />
      }
    />
  );
}

function BrowserOAuthPanel(
  props: SignInPanelProps & {
    remote: boolean;
    linkCopy: CopyFeedback;
    manualInput: string;
    onManualInputChange: (value: string) => void;
    onSubmitManual: (e: React.FormEvent) => void;
  },
) {
  const { mobile, submitting, error, activeFlow, linkCopy, manualInput } = props;
  if (activeFlow?.ownedByOtherClient) return <OtherWindowNotice />;
  if (activeFlow === null) return <StartFlow panel={props} label={props.remote ? "Open sign-in page" : "Continue in browser"} />;
  const authorizeUrl = activeFlow.authorizeUrl;
  return (
    <>
      <WaitingRow onCancelFlow={props.onCancelFlow} />
      {authorizeUrl && (
        <FlowRow>
          <span className="info-actions">
            <InfoAction onClick={() => openExternalBrowserPage(authorizeUrl)}>Open sign-in page</InfoAction>
            <InfoAction onClick={() => linkCopy.copy(authorizeUrl)}>{linkCopy.copied ? "Copied" : "Copy link"}</InfoAction>
          </span>
        </FlowRow>
      )}
      {activeFlow.manualInput !== "none" ? (
        <InlineForm
          mobile={mobile}
          submitting={submitting}
          error={error}
          submitLabel="Submit"
          canSubmit={manualInput.trim() !== ""}
          onSubmit={props.onSubmitManual}
          input={
            <Input
              aria-label="Paste code or redirect URL"
              placeholder="Paste code or redirect URL…"
              value={manualInput}
              disabled={submitting}
              {...NO_AUTOCORRECT}
              className={mobile ? TOUCH_INPUT : FLOW_INPUT}
              onChange={(e) => props.onManualInputChange(e.target.value)}
            />
          }
        />
      ) : (
        error !== null && <RowError error={error} />
      )}
    </>
  );
}

function DeviceCodePanel(props: SignInPanelProps & { codeCopy: CopyFeedback }) {
  const { mobile, error, activeFlow, codeCopy } = props;
  if (activeFlow?.ownedByOtherClient) return <OtherWindowNotice />;
  if (activeFlow === null) return <StartFlow panel={props} label="Get device code" />;
  const { userCode, verificationUrl } = activeFlow;
  return (
    <>
      {userCode ? (
        <FlowRow className="justify-between">
          <code data-testid="device-user-code" className="font-mono text-title font-semibold tracking-wider select-all">
            {userCode}
          </code>
          <span className="info-actions shrink-0">
            <InfoAction onClick={() => codeCopy.copy(userCode)}>{codeCopy.copied ? "Copied" : "Copy code"}</InfoAction>
            <InfoAction onClick={props.onCancelFlow}>Cancel</InfoAction>
          </span>
        </FlowRow>
      ) : (
        <WaitingRow label="Getting device code…" onCancelFlow={props.onCancelFlow} />
      )}
      {verificationUrl && (
        <FlowRow>
          <FlowButton mobile={mobile} onClick={() => openExternalBrowserPage(verificationUrl)}>
            Open verification page
          </FlowButton>
        </FlowRow>
      )}
      {error !== null && <RowError error={error} />}
    </>
  );
}

export function ProviderSignInBody({
  item,
  model,
  returnToAccount,
  mobile = false,
  isActive,
  onDone,
}: {
  item: ProviderStatusItem;
  model: ProvidersSettingModel;
  returnToAccount: boolean;
  mobile?: boolean;
  isActive?: () => boolean;
  onDone: () => void;
}) {
  const selection = useAuthMethodSelection(item, model.isRemoteTarget);
  const { targets, targetId, selectedMethod, variantId } = selection;
  const activeSelectionRef = useRef<{ methodId: string | null; targetId: string | undefined }>({
    methodId: selectedMethod?.id ?? null,
    targetId,
  });
  activeSelectionRef.current = { methodId: selectedMethod?.id ?? null, targetId };
  const { watchedFlowIdRef, observe } = useAuthFlowWatcher(item, model, returnToAccount, onDone);
  const [apiKey, setApiKey] = useState("");
  const [manualInput, setManualInput] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [localError, setLocalError] = useState<ErrorLike | null>(null);
  const linkCopy = useCopyFeedback();
  const codeCopy = useCopyFeedback();
  const { activeFlow, terminalFlowError } = flowStateFor(item, selectedMethod);
  const displayedError = localError ?? terminalFlowError;

  const cancelCurrentFlowIfOwned = useCallback(async () => {
    const flow = item.authFlow;
    if (flow && isProviderAuthFlowActive(flow.phase) && !flow.ownedByOtherClient) {
      await model.cancelAuth(item.vendor, { flowId: flow.flowId }).catch(() => null);
    }
  }, [item.authFlow, item.vendor, model]);

  const handleCancelFlow = async () => {
    watchedFlowIdRef.current = null;
    setLocalError(null);
    setManualInput("");
    await cancelCurrentFlowIfOwned();
  };

  const handleTargetChange = (nextTargetId: string) => {
    selection.setTargetId(nextTargetId);
    setLocalError(null);
    setApiKey("");
    const nextVisible = visibleAuthMethodsForTarget(item.authMethods, nextTargetId);
    const nextMethodId = nextVisible.some((m) => m.id === selection.methodId)
      ? selection.methodId
      : defaultProviderAuthMethodId(nextVisible, model.isRemoteTarget);
    if (nextMethodId !== selection.methodId) {
      selection.setMethodId(nextMethodId);
    }
    activeSelectionRef.current = { methodId: nextMethodId ?? nextVisible[0]?.id ?? null, targetId: nextTargetId };
    watchedFlowIdRef.current = null;
  };

  const handleMethodChange = (nextMethodId: string) => {
    if (nextMethodId === selectedMethod?.id) return;
    activeSelectionRef.current = { ...activeSelectionRef.current, methodId: nextMethodId };
    watchedFlowIdRef.current = null;
    setLocalError(null);
    setManualInput("");
    selection.setMethodId(nextMethodId);
    void cancelCurrentFlowIfOwned();
  };

  const runSubmit = async (task: () => Promise<void>) => {
    setSubmitting(true);
    setLocalError(null);
    try {
      await task();
    } catch (err) {
      setLocalError(webErrorText(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleStartInteractive = async () => {
    if (!selectedMethod || selectedMethod.kind === "api_key" || submitting) return;
    const startedMethodId = selectedMethod.id;
    const startedTargetId = targetId;
    await runSubmit(async () => {
      const updated = await model.startAuth(item.vendor, {
        methodId: startedMethodId,
        ...(selectedMethod.kind === "browser_oauth" && variantId !== undefined ? { variantId } : {}),
        ...(startedTargetId !== undefined ? { targetId: startedTargetId } : {}),
        remoteHint: model.isRemoteTarget,
      });
      if (!updated?.authFlow) return;
      const nextFlow = updated.authFlow;
      const selectionChanged =
        activeSelectionRef.current.methodId !== startedMethodId ||
        activeSelectionRef.current.targetId !== startedTargetId;
      if (selectionChanged || (isActive !== undefined && !isActive())) {
        if (nextFlow.phase !== "verifying" && isProviderAuthFlowActive(nextFlow.phase) && !nextFlow.ownedByOtherClient) {
          void model.cancelAuth(item.vendor, { flowId: nextFlow.flowId }).catch(() => null);
        }
        return;
      }
      watchedFlowIdRef.current = nextFlow.flowId;
      observe(updated);
    });
  };

  const handleSubmitManual = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeFlow || !manualInput.trim() || submitting) return;
    await runSubmit(async () => {
      const updated = await model.submitAuth(item.vendor, { flowId: activeFlow.flowId, input: manualInput.trim() });
      setManualInput("");
      if (updated && !updated.authFlow && watchedFlowIdRef.current === activeFlow.flowId) observe(updated);
    });
  };

  const handleSaveApiKey = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!apiKey.trim() || submitting) return;
    await runSubmit(async () => {
      await model.saveApiKey(item.vendor, { ...(targetId !== undefined ? { targetId } : {}), apiKey: apiKey.trim() });
      onDone();
    });
  };

  const panel: SignInPanelProps = {
    mobile,
    submitting,
    error: displayedError,
    activeFlow,
    onCancelFlow: () => void handleCancelFlow(),
    onStart: () => void handleStartInteractive(),
  };

  const isDeviceCodeActive =
    activeFlow !== null &&
    (activeFlow.phase === "waiting_device_code" || (activeFlow.userCode !== null && activeFlow.authorizeUrl === null));
  const variants =
    selectedMethod?.kind === "browser_oauth" && (selectedMethod.variants?.length ?? 0) > 1 ? selectedMethod.variants! : null;
  const oauthPanel = isDeviceCodeActive ? (
    <DeviceCodePanel {...panel} codeCopy={codeCopy} />
  ) : (
    <BrowserOAuthPanel
      {...panel}
      remote={model.isRemoteTarget}
      linkCopy={linkCopy}
      manualInput={manualInput}
      onManualInputChange={setManualInput}
      onSubmitManual={(e) => void handleSubmitManual(e)}
    />
  );

  if (item.authFlow?.phase === "verifying" && !item.authFlow.ownedByOtherClient) {
    return (
      <FlowCard>
        <WaitingRow label="Verifying…" onCancelFlow={panel.onCancelFlow} />
      </FlowCard>
    );
  }

  const methodBody =
    selectedMethod?.kind === "api_key" ? (
      <FlowCard>
        <ApiKeyForm
          {...panel}
          label={selectedMethod.label}
          placeholder={selectedMethod.placeholder}
          value={apiKey}
          onChange={setApiKey}
          onSubmit={(e) => void handleSaveApiKey(e)}
        />
      </FlowCard>
    ) : selectedMethod?.kind === "browser_oauth" ? (
      <FlowCard>
        {variants !== null && variantId !== undefined && (
          <AccountTypePicker
            variants={variants}
            value={variantId}
            disabled={activeFlow !== null || submitting}
            onChange={(next) => {
              if (activeFlow === null) selection.setVariantId(next);
            }}
          />
        )}
        {oauthPanel}
      </FlowCard>
    ) : selectedMethod?.kind === "device_code" ? (
      <FlowCard>
        <DeviceCodePanel {...panel} codeCopy={codeCopy} />
      </FlowCard>
    ) : null;

  return (
    <>
      {targets !== null && (
        <AuthTargetPicker
          targets={targets}
          value={targetId}
          disabled={activeFlow !== null || submitting}
          onChange={handleTargetChange}
        />
      )}
      {selection.visibleMethods.length > 1 && selectedMethod ? (
        <InfoTabs
          label="Sign-in method"
          value={selectedMethod.id}
          options={selection.visibleMethods.map((m) => ({ value: m.id, label: m.label }))}
          onChange={handleMethodChange}
          className="gap-3"
        >
          {methodBody}
        </InfoTabs>
      ) : (
        methodBody
      )}
    </>
  );
}

/** Account-level actions read as rows of their own card, so they sit on the page grid instead of floating under it. */
function AccountActions({
  label,
  canSwitch,
  canSignOut,
  confirming,
  busyAction,
  onSwitchAccount,
  onAskSignOut,
  onCancelSignOut,
  onSignOut,
}: {
  label: string;
  canSwitch: boolean;
  canSignOut: boolean;
  confirming: boolean;
  busyAction: string | null;
  onSwitchAccount: () => void;
  onAskSignOut: () => void;
  onCancelSignOut: () => void;
  onSignOut: () => void;
}) {
  if (!canSwitch && !canSignOut) return null;
  const busy = busyAction !== null;
  return (
    <SettingsGroup>
      {canSwitch && (
        <button type="button" data-slot="settings-row" className={cn(INFO_ROW, "justify-between gap-4")} disabled={busy} onClick={onSwitchAccount}>
          <span className="info-label type-row min-w-0 truncate text-foreground">Switch account</span>
          <ChevronRight className="info-chevron size-4 shrink-0" aria-hidden="true" />
        </button>
      )}
      {canSignOut &&
        (confirming ? (
          <div data-slot="settings-row" className={cn(INFO_ROW, "flex-wrap justify-between gap-x-4 gap-y-1")}>
            <span className="info-label type-row min-w-0 text-foreground [overflow-wrap:anywhere]">{`Sign out of ${label}?`}</span>
            <span className="info-actions ml-auto shrink-0">
              <InfoAction disabled={busy} onClick={onCancelSignOut}>
                Cancel
              </InfoAction>
              <InfoAction danger disabled={busy} onClick={onSignOut}>
                {busyAction === "signout" && <Loader2 className="size-3.5" aria-hidden="true" />}
                Sign out
              </InfoAction>
            </span>
          </div>
        ) : (
          <button type="button" data-slot="settings-row" className={cn(INFO_ROW, "info-action-danger")} disabled={busy} onClick={onAskSignOut}>
            <span className="info-label type-row min-w-0 truncate">Sign out</span>
          </button>
        ))}
    </SettingsGroup>
  );
}

export function ProviderAccountBody({
  item,
  model,
  onSwitchAccount,
  onClose,
  onRegisterEscape,
}: {
  item: ProviderStatusItem;
  model: ProvidersSettingModel;
  onSwitchAccount: () => void;
  onClose: () => void;
  onRegisterEscape?: (handler: (() => boolean) | null) => void;
}) {
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [error, setError] = useState<ErrorLike | null>(null);
  const [confirmingSignOut, setConfirmingSignOut] = useState(false);
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null);
  const [logOpen, setLogOpen] = useState(false);

  const allTargets = useMemo(() => extractProviderAuthTargets(item.authMethods), [item.authMethods]);
  const configuredTargets = useMemo(() => allTargets?.filter((t) => t.configured) ?? [], [allTargets]);
  const isMultiTarget = allTargets !== null;

  useEffect(() => {
    if (!onRegisterEscape) return;
    onRegisterEscape(() => {
      if (confirmingSignOut) {
        setConfirmingSignOut(false);
        return true;
      }
      if (confirmRemoveId !== null) {
        setConfirmRemoveId(null);
        return true;
      }
      return false;
    });
    return () => onRegisterEscape(null);
  }, [confirmRemoveId, confirmingSignOut, onRegisterEscape]);

  const updateJob = item.job?.kind === "update" ? item.job : null;
  const updateRunning = updateJob?.phase === "running";
  const updateFailed = updateJob?.phase === "failed";
  const hasUpdateLog = (updateRunning || updateFailed) && Boolean(updateJob?.logTail.trim());
  const tone = resolveItemTone(item);
  const authenticated = isProviderAuthenticated(item);
  const accountLabel = item.accountSummary ?? (authenticated ? "Signed in" : "Not signed in");
  const showCliVersionRow = Boolean(item.version) || item.canUpdate || updateRunning || updateFailed;
  const rowError = model.rowErrors[item.vendor];
  const displayedError = error ?? rowError ?? null;

  const handleUpdate = async () => {
    setBusyAction("update");
    setError(null);
    setConfirmingSignOut(false);
    setConfirmRemoveId(null);
    await model.update(item.vendor);
    setBusyAction(null);
  };

  const handleRemoveTarget = async (targetId: string) => {
    setBusyAction(`remove:${targetId}`);
    setError(null);
    try {
      const updated = await model.logout(item.vendor, { targetId });
      setConfirmRemoveId(null);
      if (updated && !isSelectable(updated.availability) && !updated.canSignOut) {
        onClose();
      }
    } catch (err) {
      setConfirmRemoveId(null);
      setError(webErrorText(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleSignOutAll = async () => {
    setBusyAction("signout");
    setError(null);
    try {
      const updated = await model.logout(item.vendor);
      if (updated && updated.installed && updated.canSignOut) {
        setConfirmingSignOut(false);
        setError(`${item.label} is still signed in. Check CLI credentials or environment variables.`);
        return;
      }
      onClose();
    } catch (err) {
      setConfirmingSignOut(false);
      setError(webErrorText(err));
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <>
      <SettingsGroup>
        <div data-slot="settings-row" className={cn(INFO_ROW, "h-7.5 justify-between gap-4")}>
          <span className="info-label shrink-0 text-minor text-foreground">Account</span>
          <span className="flex min-w-0 items-center gap-2">
            <span aria-hidden="true" data-tone={tone} className={cn("size-2 shrink-0 rounded-full", DOT_CLASS[tone])} />
            <AccountSummaryValue text={accountLabel} />
          </span>
        </div>

        {showCliVersionRow && (
          <div data-slot="settings-row">
            {updateRunning ? (
              <div className={cn(INFO_ROW, "flex-wrap items-center gap-x-3 gap-y-1 py-1")}>
                <span className="flex min-w-0 grow basis-60 items-center justify-between gap-3">
                  <span className="info-label shrink-0 text-minor text-foreground">CLI version</span>
                  <span
                    title={updateJob.progressLine ?? "Updating…"}
                    className="flex min-w-0 items-center gap-1.5 text-minor text-muted-foreground"
                  >
                    <Loader2 className="size-3.5 shrink-0" aria-hidden="true" />
                    <StatusShimmer className="min-w-0 truncate" text={updateJob.progressLine ?? "Updating…"} />
                  </span>
                </span>
                <span className="info-actions ml-auto shrink-0">
                  {hasUpdateLog && (
                    <InfoAction aria-expanded={logOpen} onClick={() => setLogOpen((v) => !v)}>
                      {logOpen ? "Hide log" : "Show log"}
                    </InfoAction>
                  )}
                  <InfoAction
                    disabled={model.busyKey === `cancel-job:${item.vendor}`}
                    onClick={() => void model.cancelJob(item.vendor, { jobId: updateJob.jobId })}
                  >
                    Cancel
                  </InfoAction>
                </span>
              </div>
            ) : (
              <div className={cn(INFO_ROW, "h-7.5 justify-between gap-4")}>
                <span className="info-label shrink-0 text-minor text-foreground">CLI version</span>
                <span className="flex min-w-0 items-center gap-3.5">
                  {item.version && (
                    <span title={item.version} className="info-val min-w-0 truncate text-minor tabular-nums">
                      {item.version}
                    </span>
                  )}
                  {item.canUpdate && (
                    <InfoAction className="shrink-0" disabled={busyAction !== null} onClick={() => void handleUpdate()}>
                      {busyAction === "update" && <Loader2 className="size-3.5" aria-hidden="true" />}
                      Update
                    </InfoAction>
                  )}
                </span>
              </div>
            )}
            {updateFailed && (
              <>
                <RowError error={updateJob.error ? { text: "Update failed", raw: updateJob.error } : "Update failed"} />
                <div className="info-actions pb-1">
                  {hasUpdateLog && (
                    <InfoAction aria-expanded={logOpen} onClick={() => setLogOpen((v) => !v)}>
                      {logOpen ? "Hide log" : "Show log"}
                    </InfoAction>
                  )}
                  <InfoAction disabled={busyAction !== null} onClick={() => void handleUpdate()}>
                    Retry
                  </InfoAction>
                </div>
              </>
            )}
            <JobLogDisclosure job={updateJob} open={logOpen} />
          </div>
        )}
      </SettingsGroup>

      {isMultiTarget && (
        <SettingsGroup
          title="Model providers"
          action={
            <span className="info-actions">
              <span className="tabular-nums">{`${configuredTargets.length} configured`}</span>
              <InfoAction disabled={busyAction !== null} onClick={onSwitchAccount}>
                Add…
              </InfoAction>
            </span>
          }
        >
          {configuredTargets.map((t) => (
            <SettingsRow key={t.id} label={t.label}>
              {() =>
                confirmRemoveId === t.id ? (
                  <span className="info-actions">
                    <InfoAction
                      danger
                      aria-label={`Confirm remove ${t.label}`}
                      disabled={busyAction !== null}
                      onClick={() => void handleRemoveTarget(t.id)}
                    >
                      {busyAction === `remove:${t.id}` && <Loader2 className="size-3.5" aria-hidden="true" />}
                      Remove
                    </InfoAction>
                    <InfoAction disabled={busyAction !== null} onClick={() => setConfirmRemoveId(null)}>
                      Cancel
                    </InfoAction>
                  </span>
                ) : (
                  <InfoAction
                    danger
                    aria-label={`Remove ${t.label}`}
                    disabled={busyAction !== null}
                    onClick={() => {
                      setConfirmRemoveId(t.id);
                      setConfirmingSignOut(false);
                      setError(null);
                    }}
                  >
                    Remove
                  </InfoAction>
                )
              }
            </SettingsRow>
          ))}
        </SettingsGroup>
      )}

      {displayedError !== null && (
        <div className="-mt-3 pb-3">
          <RowError error={displayedError} />
        </div>
      )}

      <AccountActions
        label={item.label}
        canSwitch={item.installed && !isMultiTarget && item.authMethods.length > 0}
        canSignOut={item.canSignOut}
        confirming={confirmingSignOut}
        busyAction={busyAction}
        onSwitchAccount={onSwitchAccount}
        onAskSignOut={() => {
          setConfirmingSignOut(true);
          setConfirmRemoveId(null);
          setError(null);
        }}
        onCancelSignOut={() => setConfirmingSignOut(false)}
        onSignOut={() => void handleSignOutAll()}
      />
    </>
  );
}
