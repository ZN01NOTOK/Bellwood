import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ShellContent, ShellModel } from "./components/WorkPanelShell.tsx";
import { routeDeviceOf } from "./devices.ts";
import { errorText, newClientId } from "./format.ts";
import { routeHash } from "./route.ts";
import { activeSideChatDraftFor, createReturnTargetStore, sideChatDraftKey, submitSideChatDraft } from "./side-chat-draft.ts";
import { openSideChatsOfPm } from "./side-chat-selectors.ts";
import { captureSideChatReturnTarget, resolveSideChatExit, workPanelOf, type SideChatDraftView } from "./side-panel.ts";
import { uploadFiles, useStagingStore } from "./upload.ts";

export type SideChatSend = (text: string, files: File[], id: string) => Promise<void>;

export function useSideChatSend(send: SideChatSend) {
  const pending = useRef(false);
  const retry = useRef<{ text: string; files: File[]; id: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const submit = useCallback(async (text: string, files: File[]) => {
    if (pending.current) return false;
    const previous = retry.current;
    const id = previous?.text === text && files.length === previous.files.length && files.every((file, i) => file === previous.files[i])
      ? previous.id : newClientId();
    retry.current = { text, files, id };
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      await send(text, files, id);
      retry.current = null;
      return true;
    } catch (cause) {
      setError(errorText(cause).text);
      return false;
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }, [send]);
  return { submit, busy, error };
}

export function useSideChatNavigation(model: ShellModel, c: ShellContent, panelOpen: boolean, showMobileList: (routeChanges: boolean) => void, restorePreview: (() => void) | null) {
  const { route, current, state, hub, navigate, replace } = model;
  const pm = c.active?.pm;
  const pmId = pm?.id;
  const { activeId, openWorkerConversation, workTab, toggleRail, setWorkTab } = c;
  const page = route && !model.navigation.nav.settings ? routeHash(route) : "";
  const scope = useMemo(() => pmId !== undefined && activeId !== null && pm?.archivedAt == null && page
    ? { deviceKey: current.key, pmId, pmConversationId: activeId } : null, [activeId, pmId, pm?.archivedAt, current.key, page]);
  const origin = useMemo(() => {
    const target = captureSideChatReturnTarget(workPanelOf({ route, open: panelOpen, tab: workTab }), workTab);
    return restorePreview ? { ...target, restorePreview } : target;
  }, [route, panelOpen, workTab, restorePreview]);
  const [entry, setEntry] = useState<{ page: string; draft: SideChatDraftView } | null>(null);
  const draft = entry?.page === page ? activeSideChatDraftFor(entry.draft, scope) : null;
  useEffect(() => {
    if (entry && !draft) setEntry(null);
  }, [entry, draft]);
  const open = useCallback(() => {
    if (scope && !draft) setEntry({ page, draft: { ...scope, returnTarget: origin } });
  }, [scope, draft, page, origin]);
  const discard = useCallback(() => setEntry(null), []);
  const targetKey = pmId === undefined ? null : sideChatDraftKey(current.key, pmId);
  const draftFiles = useStagingStore<string>();
  const staging = draft && targetKey ? draftFiles.of(targetKey) : null;
  useEffect(() => {
    draftFiles.retain(key => draft !== null && key === targetKey);
  }, [draftFiles, draft, targetKey]);
  const scopedTargets = useRef<{ key: string | null; store: ReturnType<typeof createReturnTargetStore> } | null>(null);
  // An unknown owner (worker lookup in flight) keeps the last device and PM's origins; only a different known owner drops them.
  if (!scopedTargets.current || (targetKey !== null && scopedTargets.current.key !== targetKey)) {
    scopedTargets.current = { key: targetKey, store: createReturnTargetStore() };
  }
  const targets = scopedTargets.current.store;
  const openFromConversation = useCallback((workerId: number) => {
    if (origin.kind !== "worker" || origin.workerId !== workerId) {
      targets.set(workerId, draft?.returnTarget ?? origin);
    }
    openWorkerConversation(workerId);
  }, [targets, draft, origin, openWorkerConversation]);
  const location = useMemo(() => ({ scope, page, draft }), [scope, page, draft]);
  const latest = useRef(location);
  latest.current = location;
  useEffect(() => {
    targets.retainThrough(c.openWorker);
  }, [c.openWorker, targets]);
  const count = pmId === undefined ? 0 : openSideChatsOfPm(state, pmId).length;
  const send = useCallback<SideChatSend>(async (text, files, clientId) => {
    if (!scope) throw new Error("Select an active project manager");
    const result = await submitSideChatDraft({
      draft: draft ?? { ...scope, returnTarget: origin }, text, files, clientId, openSideChatCount: count,
      upload: incoming => uploadFiles([...incoming], hub.client), startSideChat: hub.client.startSideChat, returnTargets: targets,
    });
    if (latest.current === location) {
      setEntry(null);
      openWorkerConversation(result.conversationId);
    } else targets.take(result.conversationId);
  }, [scope, draft, origin, count, hub.client, targets, location, openWorkerConversation]);

  const exit = (workerId?: number, keepPanel = true) => {
    if (latest.current !== location) return;
    if (activeId === null) {
      // Without a known owning PM there is no conversation to fall back to, so never guess one.
      toggleRail(keepPanel);
      if (window.history.state?.hub) window.history.back();
      else replace(null);
      return;
    }
    if (draft && restorePreview) {
      discard();
      return;
    }
    const conversation = { view: "conversation", id: activeId, ...routeDeviceOf(current.key) } as const;
    const returnTarget = draft?.returnTarget ?? (workerId === undefined ? null : targets.take(workerId));
    const next = resolveSideChatExit({
      conversation, returnTarget,
      fallbackTab: workTab, closingWorkerId: workerId,
      hasWorker: id => !!state.conversations[id] || c.railWorkers.some(worker => worker.conversationId === id),
    });
    setEntry(null);
    toggleRail(true);
    if (next.tab) {
      setWorkTab(next.tab);
      showMobileList(routeHash(next.route) !== page);
    }
    if (routeHash(next.route) !== page) navigate(next.route);
    returnTarget?.restorePreview?.();
  };
  const workerOrigin = targets.originOf(c.openWorker);
  const filesPmId = workerOrigin?.kind === "files" ? workerOrigin.pmId : null;
  return { draft, staging, filesPmId, backToPreview: !!restorePreview, open, discard, send, exit, openFromConversation };
}
export type SideChatNavigation = ReturnType<typeof useSideChatNavigation>;
