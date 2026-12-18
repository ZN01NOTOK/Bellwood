import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ShellContent, ShellModel } from "./components/WorkPanelShell.tsx";
import { useWorkPanelPreview, type FilePreviewHostApi } from "./file-preview-host.tsx";
import { errorText, newClientId } from "./format.ts";
import { activeSideChatDraftFor, sideChatDraftKey, submitSideChatDraft } from "./side-chat-draft.ts";
import { openSideChatsOfPm } from "./side-chat-selectors.ts";
import { captureSideChatReturnTarget, workPanelOf, type SideChatDraftView } from "./side-panel.ts";
import { useUnsavedGuard } from "./unsaved-guard.tsx";
import { uploadFiles, useStagingStore, type DraftSlot, type StagedFiles } from "./upload.ts";

export type SideChatSend = (text: string, files: File[], id: string) => Promise<void>;

export function useSideChatSend(send: SideChatSend | undefined) {
  const pending = useRef(false);
  const retry = useRef<{ text: string; files: File[]; id: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const submit = useCallback(async (text: string, files: File[]) => {
    if (!send || pending.current) return false;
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

export function useMobileDraftMove(send: SideChatSend | undefined, draft: DraftSlot, staging: StagedFiles) {
  const { guard } = useUnsavedGuard();
  const { submit, busy, error } = useSideChatSend(send);
  const move = useMemo(() => {
    if (!send) return undefined;
    const transfer = async () => {
      const text = draft.get().trim();
      const files = staging.files.map(item => item.file);
      let edited = false;
      const unsubscribe = draft.subscribe(() => { edited = true; });
      try {
        if (await submit(text, files)) {
          if (!edited) draft.set("");
          staging.removeSent(files);
        }
      } finally {
        unsubscribe();
      }
    };
    return () => guard(() => { void transfer(); });
  }, [send, submit, draft, staging, guard]);
  return { move, busy, error };
}

export function useSideChatNavigation(model: ShellModel, c: ShellContent, panelOpen: boolean, preview: FilePreviewHostApi) {
  const { activePreview, closePreview } = preview;
  const backToPreview = activePreview !== null;
  const { route, current, state, hub } = model;
  const pm = c.active?.pm;
  const pmId = pm?.id;
  const { activeId, openWorkerConversation, workTab } = c;
  const { settings, pageId } = model.navigation.nav;
  const page = route ? pageId : undefined;
  const scope = useMemo(() => pmId !== undefined && activeId !== null && pm?.archivedAt == null && page
    ? { deviceKey: current.key, pmId, pmConversationId: activeId } : null, [activeId, pmId, pm?.archivedAt, current.key, page]);
  const origin = useMemo(() =>
    captureSideChatReturnTarget(workPanelOf({ route, open: panelOpen, tab: workTab }), workTab), [route, panelOpen, workTab]);
  const [entry, setEntry] = useState<{ page: string; draft: SideChatDraftView } | null>(null);
  const draft = entry && entry.page === page ? activeSideChatDraftFor(entry.draft, scope) : null;
  // A reader opened during submission can outlive its draft within the same project visit.
  const draftPreview = useWorkPanelPreview(scope, "Back to side chat");
  const { activePreview: reader, closePreview: closeReader } = draftPreview;
  useEffect(() => {
    if (entry && !draft) setEntry(null);
  }, [entry, draft]);
  const open = useCallback(() => {
    if (!page || !scope || draft) return;
    closeReader();
    setEntry({ page, draft: { ...scope, returnTarget: origin } });
  }, [scope, draft, page, origin, closeReader]);
  const discard = useCallback(() => {
    closeReader();
    setEntry(null);
  }, [closeReader]);
  const openExisting = useCallback((id: number) => {
    if (draft) discard();
    if (backToPreview) closePreview();
    openWorkerConversation(id);
  }, [draft, discard, backToPreview, closePreview, openWorkerConversation]);
  const targetKey = pmId === undefined ? null : sideChatDraftKey(current.key, pmId);
  const draftFiles = useStagingStore<string>();
  const staging = draft && targetKey ? draftFiles.of(targetKey) : null;
  useEffect(() => {
    draftFiles.retain(key => draft !== null && key === targetKey);
  }, [draftFiles, draft, targetKey]);
  // Settings keeps the underlying draft but invalidates navigation from earlier requests.
  const location = useMemo(() => ({ scope, page, draft, reader, backToPreview, settings }), [scope, page, draft, reader, backToPreview, settings]);
  const latest = useRef(location);
  latest.current = location;
  const isCurrent = useCallback(() => !location.settings && latest.current === location, [location]);
  const count = pmId === undefined ? 0 : openSideChatsOfPm(state, pmId).length;
  const create = useCallback(async (view: SideChatDraftView, text: string, files: File[], clientId: string) => {
    if (!isCurrent()) throw new Error("Select an active project manager");
    return submitSideChatDraft({
      draft: view, text, files, clientId, openSideChatCount: count,
      upload: incoming => uploadFiles([...incoming], hub.client), startSideChat: hub.client.startSideChat,
    });
  }, [count, hub.client, isCurrent]);
  const move = useCallback<SideChatSend>(async (...args) => {
    if (!scope || draft) throw new Error("Select an active project manager");
    const result = await create({ ...scope, returnTarget: origin }, ...args);
    if (isCurrent()) openWorkerConversation(result.conversationId, true);
  }, [scope, draft, origin, create, isCurrent, openWorkerConversation]);
  const send = useCallback<SideChatSend>(async (...args) => {
    if (!draft) throw new Error("Select an active project manager");
    const result = await create(draft, ...args);
    setEntry(prev => prev?.draft === draft ? null : prev);
    if (isCurrent()) openWorkerConversation(result.conversationId, true);
  }, [draft, create, isCurrent, openWorkerConversation]);

  return { draft, draftPreview, staging, backToPreview, open, openExisting, discard, move, send, isCurrent };
}
export type SideChatNavigation = ReturnType<typeof useSideChatNavigation>;
