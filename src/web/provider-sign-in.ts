import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ProviderStatusItem } from "../shared/index.ts";
import { webErrorText, type ErrorLike } from "./format.ts";
import {
  defaultProviderAuthMethodId,
  defaultProviderAuthTargetId,
  extractProviderAuthTargets,
  isProviderAuthFlowActive,
  useCopyFeedback,
  visibleAuthMethodsForTarget,
  type CachedProviderItem,
  type ProvidersSettingModel,
} from "./settings-model.ts";

export function openExternalBrowserPage(url: string): void {
  try {
    window.open(url, "_blank", "noopener,noreferrer");
  } catch {
  }
}

export function isProviderAuthenticated(item: ProviderStatusItem): boolean {
  return item.installed && item.availability === "available";
}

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
    if (flow?.phase === "verifying") {
      watchedFlowIdRef.current = flow.ownedByOtherClient ? null : flow.flowId;
      return;
    }
    const watched = watchedFlowIdRef.current;
    if (watched && model.isAuthFlowCancelled(vendor, watched)) {
      watchedFlowIdRef.current = null;
      return;
    }
    const owned = flow !== null && !flow.ownedByOtherClient && watched === flow.flowId;
    if (owned && flow.phase === "starting") return;
    // A late action from a closed sheet can update the row, but cannot finish a reopened sheet.
    if (!returnToAccount && isProviderAuthenticated(current) && (owned || !current.fromAction)) {
      watchedFlowIdRef.current = null;
      if (owned && (flow.phase === "waiting_browser" || flow.phase === "waiting_device_code")) {
        void model.cleanupAuth(vendor, flow.flowId);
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
export type SignInFlow = NonNullable<ProviderStatusItem["authFlow"]>;

function flowStateFor(item: ProviderStatusItem, method: SignInMethod | null) {
  const flow = method !== null && item.authFlow?.methodId === method.id ? item.authFlow : null;
  const activeFlow = flow && isProviderAuthFlowActive(flow.phase) ? flow : null;
  const terminalFlowError = flow !== null && (flow.phase === "failed" || flow.phase === "expired") && flow.error ? flow.error : null;
  return { activeFlow, terminalFlowError };
}

export function useProviderSignIn({
  item,
  model,
  returnToAccount,
  isActive,
  onDone,
}: {
  item: ProviderStatusItem;
  model: ProvidersSettingModel;
  returnToAccount: boolean;
  isActive?: () => boolean;
  onDone: () => void;
}) {
  const selection = useAuthMethodSelection(item, model.isRemoteTarget);
  const { targetId, selectedMethod, variantId } = selection;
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

  const handleCancelFlow = async () => {
    watchedFlowIdRef.current = null;
    setLocalError(null);
    setManualInput("");
    const flow = item.authFlow;
    if (flow && isProviderAuthFlowActive(flow.phase) && !flow.ownedByOtherClient) {
      await model.cancelAuth(item.vendor, flow.flowId);
    }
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
    if (activeFlow && !activeFlow.ownedByOtherClient) {
      void model.cleanupAuth(item.vendor, activeFlow.flowId);
    }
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
      const active = () => activeSelectionRef.current.methodId === startedMethodId &&
        activeSelectionRef.current.targetId === startedTargetId && (isActive?.() ?? true);
      await model.startAuth(item.vendor, {
        methodId: startedMethodId,
        ...(selectedMethod.kind === "browser_oauth" && variantId !== undefined ? { variantId } : {}),
        ...(startedTargetId !== undefined ? { targetId: startedTargetId } : {}),
        remoteHint: model.isRemoteTarget,
      }, {
        active,
        claim: (id, current) => {
          watchedFlowIdRef.current = id;
          if (current?.authFlow?.flowId === id) observe(current);
        },
      });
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

  const isDeviceCodeActive =
    activeFlow !== null &&
    (activeFlow.phase === "waiting_device_code" || (activeFlow.userCode !== null && activeFlow.authorizeUrl === null));
  const variants =
    selectedMethod?.kind === "browser_oauth" && (selectedMethod.variants?.length ?? 0) > 1 ? selectedMethod.variants! : null;

  return { selection, apiKey, setApiKey, manualInput, setManualInput, submitting, linkCopy, codeCopy, activeFlow, displayedError,
    handleCancelFlow, handleTargetChange, handleMethodChange, handleStartInteractive, handleSubmitManual, handleSaveApiKey, isDeviceCodeActive, variants };
}

export interface ProvidersHostSession {
  isMounted: () => boolean;
  registerCancel: (cancel: (() => void) | null) => void;
}

export function useOwnedAuthCancellation(
  inSignIn: boolean,
  sheetItem: ProviderStatusItem | undefined,
  deviceKey: string,
  cleanupAuth: ProvidersSettingModel["cleanupAuth"],
  session?: ProvidersHostSession,
): () => void {
  const activeRef = useRef<(() => void) | null>(null);
  const prevDeviceKeyRef = useRef(deviceKey);

  const cancel = useCallback(() => {
    const active = activeRef.current;
    if (active === null) return;
    activeRef.current = null;
    active();
  }, []);

  const flow = sheetItem?.authFlow;
  const flowId = inSignIn && flow && !flow.ownedByOtherClient && flow.phase !== "verifying" && isProviderAuthFlowActive(flow.phase)
    ? flow.flowId
    : null;
  const vendor = flowId !== null && sheetItem !== undefined ? sheetItem.vendor : null;

  useEffect(() => {
    session?.registerCancel(cancel);
  }, [cancel, session]);

  useEffect(() => {
    if (prevDeviceKeyRef.current !== deviceKey) {
      prevDeviceKeyRef.current = deviceKey;
      cancel();
    }
    activeRef.current = vendor !== null && flowId !== null ? () => void cleanupAuth(vendor, flowId) : null;
  }, [cancel, cleanupAuth, deviceKey, flowId, vendor]);

  return cancel;
}

