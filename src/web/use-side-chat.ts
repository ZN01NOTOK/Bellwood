import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { createStore, useStore } from "zustand";
import type { ShellContent, ShellModel } from "./components/WorkPanelShell.tsx";
import { useWorkPanelPreview, type FilePreviewHostApi } from "./file-preview-host.tsx";
import { errorText, newClientId } from "./format.ts";
import { useLeaveCheck } from "./leave-checks.ts";
import { holdRead, onReadScopeRemoved, scopeCovers, type ReadScope, type ReadTarget } from "./read-scope.ts";
import { activeSideChatDraftFor, sideChatDraftKey, sideChatOwner, submitSideChatDraft } from "./side-chat-draft.ts";
import { openSideChatsOfPm } from "./side-chat-selectors.ts";
import { captureSideChatReturnTarget, workPanelOf, type SideChatDraftView } from "./side-panel.ts";
import { useUnsavedGuard } from "./unsaved-guard.tsx";
import { draftRevision, useDraftStore, useStagingStore, type DraftSlot, type StagedFiles } from "./upload.ts";

export type SideChatSend = (text: string, files: File[], id: string) => Promise<void>;

interface SendFailure {
  readonly cause: unknown;
}

export interface SideChatStart {
  readonly archivedAt?: number | null | undefined;
  readonly uncertain?: { missing: boolean; dismiss: () => void };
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
  readonly version: string | undefined;
  readonly text: string;
  readonly files: WeakRef<File>[];
  readonly id: string;
  /** False once its project ended. The next one can have the same number and so keep this screen, but none of this. */
  readonly held: () => boolean;
  readonly visit: SideChatDraftView | null;
  readonly failure?: SendFailure;
}

const createAttempt = () => createStore<Attempt | null>(() => null);
type Attempts = ReturnType<typeof createAttempt>;

// An empty text slot can be collected between visits even while its files are still staged.
const moves = new WeakMap<DraftSlot | File, { owner: string; attempts: Attempts }>();

function draftMoves(draft: DraftSlot, { owner, files }: StagedFiles) {
  const keys = [draft, ...files.map(item => item.file)];
  const entry = keys.map(key => moves.get(key)).find(value => value?.owner === owner) ?? { owner, attempts: createAttempt() };
  for (const key of keys) moves.set(key, entry);
  return entry.attempts;
}

function currentAttempt(attempt: Attempt | null, visit: SideChatDraftView | null) {
  return attempt?.held() && attempt.visit === visit ? attempt : null;
}

export function useSideChatSend(send: SideChatSend | undefined, owner: ReadTarget, visit: SideChatDraftView | null = null) {
  const [attempts] = useState(createAttempt);
  useEffect(() => {
    if (attempts.getState()?.visit !== visit) attempts.setState(null);
  }, [attempts, visit]);
  return useSubmission(send, owner, attempts, visit);
}

function useSubmission(send: SideChatSend | undefined, { device, pmId, conversationId }: ReadTarget, attempts: Attempts, visit: SideChatDraftView | null) {
  const current = currentAttempt(useStore(attempts), visit);
  const submit = useCallback(async (text: string, files: File[], version?: string) => {
    const previous = currentAttempt(attempts.getState(), visit);
    if (!send || (previous && previous.failure === undefined)) return false;
    const id = previous?.text === text && previous.version === version && files.length === previous.files.length && files.every((file, i) => file === previous.files[i]?.deref())
      ? previous.id : newClientId();
    const own: Attempt = { text, version, files: files.map(file => new WeakRef(file)), id, held: holdRead({ device, pmId, conversationId }), visit };
    const settle = (attempt: Attempt | null) => {
      if (attempts.getState() === own) attempts.setState(attempt, true);
    };
    attempts.setState(own, true);
    try {
      await send(text, files, id);
      settle(null);
      return own.held();
    } catch (cause) {
      settle(own.held() ? { ...own, failure: { cause } } : null);
      return false;
    }
  }, [send, device, pmId, conversationId, visit, attempts]);
  const failure = current?.failure ?? null;
  return { submit, busy: current !== null && failure === null, error: failure === null ? "" : errorText(failure.cause).text, failure, current };
}

function moveVersion(draft: DraftSlot, staging: StagedFiles) {
  return JSON.stringify([draft.get() ? draftRevision(draft) : null, ...staging.files.map(item => item.key)]);
}

export function useMobileDraftMove(send: SideChatSend | undefined, owner: ReadTarget, draft: DraftSlot, staging: StagedFiles) {
  const { guard } = useUnsavedGuard();
  const attempts = draftMoves(draft, staging);
  const { submit, busy, error, current } = useSubmission(send, owner, attempts, null);
  const stale = useStore(draft.store, () => !!current?.failure && current.version !== moveVersion(draft, staging));
  useEffect(() => {
    if (stale && attempts.getState() === current) attempts.setState(null);
  }, [attempts, current, stale]);
  const moving = useCallback(() => {
    const attempt = currentAttempt(attempts.getState(), null);
    return attempt !== null && !attempt.failure;
  }, [attempts]);
  const move = useMemo(() => {
    if (!send) return undefined;
    const transfer = async () => {
      const text = draft.get().trim();
      const files = staging.files.map(item => item.file);
      let edited = false;
      const unsubscribe = draft.subscribe(() => { edited = true; });
      try {
        if (await submit(text, files, moveVersion(draft, staging))) {
          if (!edited) draft.set("");
          staging.removeSent(files);
        }
      } finally {
        unsubscribe();
      }
    };
    return () => guard(() => { void transfer(); });
  }, [send, submit, draft, staging, guard]);
  return { move, busy, error: stale ? "" : error, moving };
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
