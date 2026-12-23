import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import type { ShellContent, ShellModel } from "./components/WorkPanelShell.tsx";
import { useWorkPanelPreview, type FilePreviewHostApi } from "./file-preview-host.tsx";
import { errorText, newClientId } from "./format.ts";
import { useLeaveCheck } from "./leave-checks.ts";
import { holdRead, onReadScopeRemoved, scopeCovers, type ReadScope, type ReadTarget } from "./read-scope.ts";
import { activeSideChatDraftFor, sideChatDraftKey, sideChatOwner, submitSideChatDraft } from "./side-chat-draft.ts";
import { openSideChatsOfPm } from "./side-chat-selectors.ts";
import { captureSideChatReturnTarget, workPanelOf, type SideChatDraftView } from "./side-panel.ts";
import { useUnsavedGuard } from "./unsaved-guard.tsx";
import { useDraftStore, useStagingStore, type DraftSlot, type StagedFiles } from "./upload.ts";

export type SideChatSend = (text: string, files: File[], id: string) => Promise<void>;

interface SendFailure {
  readonly cause: unknown;
}

export interface SideChatStart {
  readonly draft: SideChatDraftView;
  readonly text: DraftSlot;
  readonly staging: StagedFiles;
  readonly submit: (text: string, files: File[]) => Promise<boolean>;
  readonly busy: boolean;
  readonly error: string;
  /** What the last send failed with, for a screen that words it itself. */
  readonly failure: SendFailure | null;
}

const NO_TARGET: ReadTarget = { device: null };

interface Attempt {
  readonly text: string;
  readonly files: File[];
  readonly id: string;
  /** False once its project ended. The next one can have the same number and so keep this screen, but none of this. */
  readonly held: () => boolean;
  readonly visit: SideChatDraftView | null;
  readonly failure?: SendFailure;
}

export function useSideChatSend(send: SideChatSend | undefined, { device, pmId, conversationId }: ReadTarget, visit: SideChatDraftView | null = null) {
  const latest = useRef<Attempt | null>(null);
  const [shown, setShown] = useState<Attempt | null>(null);
  // A reader can cover the draft, but discarding it must release its files and invalidate any late result.
  useEffect(() => {
    if (latest.current && latest.current.visit !== visit) {
      latest.current = null;
      setShown(null);
    }
  }, [visit]);
  const submit = useCallback(async (text: string, files: File[]) => {
    const previous = latest.current?.held() && latest.current.visit === visit ? latest.current : null;
    if (!send || (previous && previous.failure === undefined)) return false;
    const id = previous?.text === text && files.length === previous.files.length && files.every((file, i) => file === previous.files[i])
      ? previous.id : newClientId();
    const own: Attempt = { text, files, id, held: holdRead({ device, pmId, conversationId }), visit };
    const settle = (attempt: Attempt | null) => {
      if (latest.current !== own) return;
      latest.current = attempt;
      setShown(attempt);
    };
    latest.current = own;
    setShown(own);
    try {
      await send(text, files, id);
      settle(null);
      return true;
    } catch (cause) {
      settle(own.held() ? { ...own, failure: { cause } } : null);
      return false;
    }
  }, [send, device, pmId, conversationId, visit]);
  const current = shown?.held() && shown.visit === visit ? shown : null;
  const failure = current?.failure ?? null;
  return { submit, busy: current !== null && failure === null, error: failure === null ? "" : errorText(failure.cause).text, failure };
}

export function useMobileDraftMove(send: SideChatSend | undefined, owner: ReadTarget, draft: DraftSlot, staging: StagedFiles) {
  const { guard } = useUnsavedGuard();
  const { submit, busy, error } = useSideChatSend(send, owner);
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
  const handleEnd = useEffectEvent((ended: ReadScope) => { if (scope && scopeCovers(ended, sideChatOwner(scope))) discard(); });
  useEffect(() => onReadScopeRemoved((ended) => handleEnd(ended)), []);
  const openExisting = useCallback((id: number) => {
    if (draft) discard();
    if (backToPreview) closePreview();
    openWorkerConversation(id);
  }, [draft, discard, backToPreview, closePreview, openWorkerConversation]);
  const targetKey = pmId === undefined ? null : sideChatDraftKey(current.key, pmId);
  const draftFiles = useStagingStore<string>();
  const staging = draft && targetKey ? draftFiles.of(targetKey) : null;
  const draftTexts = useDraftStore<string>(false);
  const text = draft && targetKey ? draftTexts.of(targetKey) : null;
  useEffect(() => {
    const isOpen = (key: string) => draft !== null && key === targetKey;
    draftFiles.retain(isOpen);
    draftTexts.retain(isOpen);
  }, [draftFiles, draftTexts, draft, targetKey]);
  useLeaveCheck("unsaved", draft !== null);
  // Settings keeps the underlying draft but invalidates navigation from earlier requests.
  const location = useMemo(() => ({ scope, page, draft, reader, backToPreview, settings }), [scope, page, draft, reader, backToPreview, settings]);
  const latest = useRef(location);
  latest.current = location;
  const isCurrent = useCallback(() => !location.settings && latest.current === location, [location]);
  const count = pmId === undefined ? 0 : openSideChatsOfPm(state, pmId).length;
  const create = useCallback(async (view: SideChatDraftView, text: string, files: File[], clientId: string) => {
    if (!isCurrent()) throw new Error("Select an active project manager");
    return submitSideChatDraft({
      draft: view, text, files, clientId, openSideChatCount: count, client: hub.client,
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
  const first = useSideChatSend(draft ? send : undefined, draft ? sideChatOwner(draft) : NO_TARGET, draft);
  const start: SideChatStart | null = draft && staging && text ? { draft, text, staging, ...first } : null;

  return { draft, draftPreview, staging, start, backToPreview, open, openExisting, discard, move, send, isCurrent };
}
export type SideChatNavigation = ReturnType<typeof useSideChatNavigation>;
