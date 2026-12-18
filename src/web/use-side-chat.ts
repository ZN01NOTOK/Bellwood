import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ShellContent, ShellModel } from "./components/WorkPanelShell.tsx";
import type { FilePreviewHostApi } from "./file-preview-host.tsx";
import { errorText, newClientId } from "./format.ts";
import { activeSideChatDraftFor, sideChatDraftKey, submitSideChatDraft } from "./side-chat-draft.ts";
import { openSideChatsOfPm } from "./side-chat-selectors.ts";
import { captureSideChatReturnTarget, workPanelOf, type SideChatDraftView } from "./side-panel.ts";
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
  useEffect(() => {
    if (entry && !draft) setEntry(null);
  }, [entry, draft]);
  const open = useCallback(() => {
    if (page && scope && !draft) setEntry({ page, draft: { ...scope, returnTarget: origin } });
  }, [scope, draft, page, origin]);
  const discard = useCallback(() => setEntry(null), []);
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
  const location = useMemo(() => ({ scope, page, draft, backToPreview, settings }), [scope, page, draft, backToPreview, settings]);
  const latest = useRef(location);
  latest.current = location;
  const isCurrent = useCallback(() => !location.settings && latest.current === location, [location]);
  const count = pmId === undefined ? 0 : openSideChatsOfPm(state, pmId).length;
  const create = useCallback(async (submitted: SideChatDraftView | null, text: string, files: File[], clientId: string) => {
    if (!scope || !isCurrent()) throw new Error("Select an active project manager");
    const result = await submitSideChatDraft({
      draft: submitted ?? { ...scope, returnTarget: origin }, text, files, clientId, openSideChatCount: count,
      upload: incoming => uploadFiles([...incoming], hub.client), startSideChat: hub.client.startSideChat,
    });
    if (submitted) setEntry(prev => prev?.draft === submitted ? null : prev);
    if (isCurrent() && submitted === draft) openWorkerConversation(result.conversationId, true);
  }, [scope, draft, origin, count, hub.client, isCurrent, openWorkerConversation]);
  const move = useCallback<SideChatSend>((...args) => create(null, ...args), [create]);
  const send = useCallback<SideChatSend>((...args) => create(draft, ...args), [create, draft]);

  return { draft, staging, backToPreview, open, openExisting, discard, move, send, isCurrent };
}
export type SideChatNavigation = ReturnType<typeof useSideChatNavigation>;
