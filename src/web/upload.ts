import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createStore, type StoreApi } from "zustand";
import {
  ATTACHMENTS_TOO_MANY_MESSAGE,
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_DROPPED_FOLDER_ENTRIES,
  MAX_UPLOAD_BYTES,
  UPLOAD_CLIENT_CONCURRENCY,
  type Attachment,
  type WorkerPick,
} from "../shared/index.ts";
import { dropRestoredDrafts, joinDrafts, registerDraftSource, rewriteStoredDrafts, takeRestoredDraft, trackUpload, type OwnedDraft } from "./auto-reload.ts";
import { accessRevoked, type HubClient } from "./client.ts";
import { ENDED_TARGET, type DraftOwner, type DraftOwners } from "./draft-owners.ts";
import { createStagedPreviewPool, isStagedImageFile } from "./staged-preview.ts";
import { registerLeaveCheck } from "./leave-checks.ts";
import { STAGED_SLOTS_MAX } from "./limits.ts";
import { ErrorNotice, errorText, newClientId, type ErrorLike } from "./format.ts";

export interface StagedFile {
  key: string;
  file: File;
  previewUrl?: string | null;
}

const MB = 1024 * 1024;

export const NOTICE_AUTO_HIDE_MS = 4_000;

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < MB) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / MB).toFixed(bytes < 10 * MB ? 1 : 0)} MB`;
}

function rejectionOf(file: File): string | null {
  if (file.size === 0) return "is empty, skipped";
  if (file.size > MAX_UPLOAD_BYTES) return `is over ${MAX_UPLOAD_BYTES / MB} MB, skipped`;
  return null;
}

export function stageFiles(
  current: StagedFile[],
  incoming: File[],
  skipped: string[] = [],
): { files: StagedFile[]; notice: string | null } {
  const files = [...current];
  const problems = [...skipped];
  let dropped = false;
  for (const file of incoming) {
    const reason = rejectionOf(file);
    if (reason !== null) {
      problems.push(`"${file.name}" ${reason}`);
    } else if (files.length >= MAX_ATTACHMENTS_PER_MESSAGE) {
      dropped = true;
    } else {
      files.push({ key: newClientId(), file });
    }
  }
  if (dropped) problems.push(`${ATTACHMENTS_TOO_MANY_MESSAGE}; extra files skipped`);
  return { files, notice: problems.length === 0 ? null : problems.join("; ") };
}

type DroppedItem = { file: File } | { folder: FileSystemDirectoryEntry };

// Tests and older browsers may expose files without items.
export type DroppedData = Pick<DataTransfer, "files"> & { items?: DataTransferItemList };

interface FolderFiles {
  readonly files: File[];
  readonly skipped: string[];
}
export type IncomingFiles = File[] | Promise<FolderFiles>;

/** A folder takes time to read, so it is delivered at once as a promise: the receiver has to know that it is on its way. */
export function readDropped(data: DroppedData, deliver: (incoming: IncomingFiles) => void): void {
  const items = droppedItems(data);
  deliver(items.every((item): item is { file: File } => "file" in item) ? items.map((item) => item.file) : readItems(items));
}

function droppedItems(data: DroppedData): DroppedItem[] {
  const fromItems = Array.from(data.items ?? []).flatMap((item): DroppedItem[] => {
    if (item.kind !== "file") return [];
    const entry = item.webkitGetAsEntry?.();
    if (entry?.isDirectory) return [{ folder: entry as FileSystemDirectoryEntry }];
    const file = item.getAsFile();
    return file === null ? [] : [{ file }];
  });
  return fromItems.length > 0 ? fromItems : Array.from(data.files, (file) => ({ file }));
}

async function readItems(items: DroppedItem[]): Promise<FolderFiles> {
  const left = { files: MAX_ATTACHMENTS_PER_MESSAGE + 1, entries: MAX_DROPPED_FOLDER_ENTRIES };
  const files: File[] = [];
  const skipped: string[] = [];
  for (const item of items) {
    if (left.files <= 0) break;
    if ("file" in item) {
      files.push(item.file);
      left.files--;
      continue;
    }
    try {
      const found = await readFolder(item.folder, left);
      if (found.length === 0) skipped.push(`Folder "${item.folder.name}" is empty, skipped`);
      files.push(...found);
    } catch {
      skipped.push(`Couldn't read folder "${item.folder.name}", skipped`);
    }
  }
  return { files, skipped };
}

async function readFolder(root: FileSystemDirectoryEntry, left: { files: number; entries: number }): Promise<File[]> {
  const files: File[] = [];
  const folders = [root];
  for (let dir = folders.shift(); dir !== undefined; dir = folders.shift()) {
    const reader = dir.createReader();
    // readEntries returns batches (Chrome caps each at 100) until an empty array.
    for (let batch = await readBatch(reader); batch.length > 0; batch = await readBatch(reader)) {
      for (const entry of batch) {
        if (entry.name.startsWith(".")) continue;
        if (left.files <= 0 || left.entries <= 0) return files;
        left.entries--;
        if (entry.isDirectory) {
          folders.push(entry as FileSystemDirectoryEntry);
        } else if (entry.isFile) {
          files.push(await fileOf(entry as FileSystemFileEntry));
          left.files--;
        }
      }
    }
  }
  return files;
}

const readBatch = (reader: FileSystemDirectoryReader) =>
  new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject));
const fileOf = (entry: FileSystemFileEntry) => new Promise<File>((resolve, reject) => entry.file(resolve, reject));

function uploadFailure(name: string, err: unknown): ErrorNotice {
  const reason = errorText(err);
  return new ErrorNotice({ ...reason, text: `"${name}" failed to upload: ${reason.text}` });
}

export interface UploadOwner {
  readonly client: Pick<HubClient, "postUpload">;
  /** From `holdRead` when Send was pressed. */
  readonly held: () => boolean;
  /** What to report once `held` is false. */
  readonly ended?: () => Error;
}

/**
 * Uploads a few files at a time, then hands them to `send` in their order. The owner is asked again before each of these
 * steps, so nothing starts for one that ended. Requests already out may finish.
 */
export async function uploadThenSend<T>(files: readonly File[], { client, held, ended = accessRevoked }: UploadOwner, send: (attachments: Attachment[]) => T | Promise<T>): Promise<T> {
  const results: Attachment[] = new Array(files.length);
  let next = 0;
  let failure: Error | null = null;
  const worker = async () => {
    while (failure === null && next < files.length) {
      const index = next++;
      const file = files[index]!;
      try {
        results[index] = await client.postUpload(file, file.name, held);
      } catch (err) {
        failure ??= uploadFailure(file.name, err);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(UPLOAD_CLIENT_CONCURRENCY, files.length) }, worker));
  if (!held()) throw ended();
  if (failure !== null) throw failure;
  return send(results);
}

export interface ComposerNotice {
  message: ErrorLike;
  kind: "skipped" | "failed";
}

export interface StagedFiles {
  /** A new one once what was staged here ended. From then on nothing done through this object reaches the next owner. */
  owner: string;
  files: StagedFile[];
  busy: boolean;
  notice: ComposerNotice | null;
  add: (incoming: IncomingFiles) => void;
  remove: (key: string) => void;
  removeSent: (sent: File[]) => void;
  dismissNotice: () => void;
  track: (result: void | Promise<void>) => void;
  ensurePreviews?: () => void;
}

interface Slot {
  upload?: Promise<void>;
  files: StagedFile[];
  busy: boolean;
  notice: ComposerNotice | null;
}
const EMPTY_SLOT: Slot = { files: [], busy: false, notice: null };

export function useStagingStore<K extends string | number>(protect = false) {
  const [, setRevision] = useState(0);
  const slots = useRef(new Map<K, Slot>()).current;
  // Outlives an empty or evicted slot, so files still being read or chosen know whose they are. Only `retain` ends one, which leaves at most one per conversation still known.
  const owners = useRef(new Map<K, string>()).current;
  // The folders the browser still reads, with the conversation each was given to. Once one is off the list, its files are dropped.
  const reads = useRef(new Map<Promise<FolderFiles>, K>()).current;
  const cache = useRef(new Map<K, { slot: Slot; staged: StagedFiles }>()).current;
  const [pool] = useState(() => createStagedPreviewPool({ onEvict(fileKey) {
    for (const [key, slot] of slots) {
      if (slot.files.some(item => item.key === fileKey)) {
        slots.set(key, { ...slot, files: slot.files.map(item => item.key === fileKey ? { ...item, previewUrl: null } : item) });
        break;
      }
    }
  } }));

  const forget = useCallback((key: K) => {
    for (const item of slots.get(key)?.files ?? []) pool.release(item.key);
    slots.delete(key);
    cache.delete(key);
  }, [slots, cache, pool]);

  const update = useCallback((key: K, change: (slot: Slot) => Slot) => {
    const prev = slots.get(key) ?? EMPTY_SLOT;
    const next = change(prev);
    if (next === prev) return;
    for (const item of prev.files) if (!next.files.some(f => f.key === item.key)) pool.release(item.key);
    slots.delete(key);
    slots.set(key, next);
    if (slots.size > STAGED_SLOTS_MAX) {
      const idle = [...slots].filter(([, s]) => !s.busy && (!protect || !s.files.length));
      for (const [expired] of idle.slice(0, Math.max(0, (protect ? slots.size : idle.length) - STAGED_SLOTS_MAX - Number(protect)))) forget(expired);
    }
    setRevision(n => n + 1);
  }, [slots, pool, forget, protect]);

  const of = useCallback(
    (key: K): StagedFiles => {
      const slot = slots.get(key) ?? EMPTY_SLOT;
      const cached = cache.get(key);
      if (cached && cached.slot === slot) return cached.staged;
      const owner = owners.get(key) ?? newClientId();
      owners.set(key, owner);
      const change = (apply: (slot: Slot) => Slot) => { if (owners.get(key) === owner) update(key, apply); };
      const stage = ({ files, skipped }: FolderFiles) => {
        const current = slots.get(key) ?? EMPTY_SLOT;
        if (current.busy || (files.length === 0 && skipped.length === 0)) return;
        change((s) => {
          if (protect && !s.files.length && [...slots.values()].filter(item => item.files.length).length >= STAGED_SLOTS_MAX) {
            return { ...s, notice: { kind: "skipped", message: "Files not added. Send or remove files in another draft first." } };
          }
          const next = stageFiles(s.files, files, skipped);
          return { ...s, files: next.files.map(item => item.previewUrl !== undefined ? item : { ...item, previewUrl: pool.acquire(item.key, item.file) }), notice: next.notice === null ? null : { message: next.notice, kind: "skipped" } };
        });
      };
      const staged: StagedFiles = {
        owner,
        files: slot.files,
        ensurePreviews: () => change(current => {
          let changed = false;
          const files = current.files.map(item => {
            if (!isStagedImageFile(item.file) || pool.has(item.key)) return item;
            const previewUrl = pool.acquire(item.key, item.file);
            if (!previewUrl && !item.previewUrl) return item;
            changed = true;
            return { ...item, previewUrl };
          });
          return changed ? { ...current, files } : current;
        }),
        busy: slot.busy,
        notice: slot.notice,
        add: (incoming) => {
          if (Array.isArray(incoming)) return stage({ files: incoming, skipped: [] });
          if (owners.get(key) !== owner) return;
          reads.set(incoming, key);
          const end = (read?: FolderFiles) => { if (reads.delete(incoming) && read) stage(read); };
          void incoming.then(end, () => end());
        },
        remove: (fileKey) => {
          const current = slots.get(key) ?? EMPTY_SLOT;
          if (current.busy) return;
          change((s) => ({ ...s, files: s.files.filter((f) => f.key !== fileKey), notice: null }));
        },
        removeSent: sent => {
          const keys = new Set(slot.files.filter(item => sent.includes(item.file)).map(item => item.key));
          change(s => s.files.some(f => keys.has(f.key)) ? { ...s, files: s.files.filter(f => !keys.has(f.key)) } : s);
        },
        dismissNotice: () => {
          if ((slots.get(key) ?? EMPTY_SLOT).notice === null) return;
          change((s) => ({ ...s, notice: null }));
        },
        track: (result) => {
          change((s) => (s.notice === null ? s : { ...s, notice: null }));
          if (result === undefined) return;
          trackUpload(result);
          change(s => ({ ...s, busy: true, upload: result }));
          void result.then(
            () => change(s => s.upload === result ? { ...s, busy: false, upload: undefined } : s),
            (err: unknown) => {
              const message = err instanceof ErrorNotice ? err.info : err instanceof Error ? err.message : "Upload failed";
              change(s => s.upload === result ? { ...s, busy: false, upload: undefined, notice: { message, kind: "failed" } } : s);
            },
          );
        },
      };
      cache.set(key, { slot, staged });
      if (cache.size > STAGED_SLOTS_MAX) cache.delete(cache.keys().next().value!);
      return staged;
    },
    [slots, owners, reads, cache, update, pool, protect],
  );

  const retain = useCallback((keep: (key: K) => boolean) => {
    const ended = [...owners.keys()].filter(key => !keep(key));
    for (const key of ended) {
      owners.delete(key);
      forget(key);
    }
    for (const [read, key] of reads) if (!owners.has(key)) reads.delete(read);
    // An open composer still holds the ended one, which takes nothing in any more.
    if (ended.length > 0) setRevision(n => n + 1);
  }, [owners, reads, forget]);
  useEffect(() => () => retain(() => false), [retain]);
  useEffect(() => registerLeaveCheck("reading", () => reads.size > 0), [reads]);
  useEffect(() => registerLeaveCheck("files", () => [...slots.values()].some(slot => slot.files.length > 0)), [slots]);

  return useMemo(() => ({ of, retain }), [of, retain]);
}

export function useNoticeAutoHide({ notice, dismissNotice }: Pick<StagedFiles, "notice" | "dismissNotice">): void {
  const dismiss = useEffectEvent(dismissNotice);
  useEffect(() => {
    if (notice?.kind !== "skipped") return;
    const timer = setTimeout(dismiss, NOTICE_AUTO_HIDE_MS);
    return () => clearTimeout(timer);
  }, [notice]);
}

export interface DraftSlot {
  attempt?: StoreApi<OwnedDraft["attempt"]>;
  store: StoreApi<string>;
  get: () => string;
  set: (value: string) => void;
  clearIfMatch: (trimmed: string) => void;
  subscribe: (listener: () => void) => () => void;
  pick: StoreApi<WorkerPick | null>;
  getPick: () => WorkerPick | null;
  setPick: (pick: WorkerPick | null) => void;
  clearPickIfMatch: (sent: WorkerPick | null) => void;
  /** Key of the project Router's draft is addressed to, picked with @, or `ENDED_TARGET`. */
  target: StoreApi<string | null>;
  getTarget: () => string | null;
  setTarget: (key: string | null, start?: number) => void;
  getTargetStart: () => number | undefined;
  clearTargetIfMatch: (sent: string | null) => void;
  /** Whom a target kept across a reload was picked for, until it is known to lead there still. Null: it can be used. */
  heldTarget: StoreApi<DraftOwner | null>;
  focusRev: StoreApi<number>;
  restore: (text: string, workerPick: WorkerPick | null) => void;
}

const revisions = new WeakMap<DraftSlot, number>();
export const draftRevision = (draft: DraftSlot) => revisions.get(draft) ?? 0;

interface DraftEntry {
  slot: DraftSlot;
  gc: () => void;
  /** Takes in an earlier draft, above what was typed meanwhile. */
  claim: (earlier: OwnedDraft) => void;
}

export function useDraftStore<K extends string | number>(persist = true, owners?: DraftOwners) {
  const slotsRef = useRef(new Map<K, DraftEntry>());
  const ownersRef = useRef(owners);
  ownersRef.current = owners;

  const of = useCallback((key: K): DraftSlot => {
    const existing = slotsRef.current.get(key);
    if (existing) return existing.slot;
    for (const [k, prev] of slotsRef.current) {
      if (k !== key) prev.gc();
    }
    const restored = persist ? takeRestoredDraft(String(key), ownersRef.current) : null;
    const store = createStore<string>(() => restored?.text ?? "");
    const attempt = createStore<OwnedDraft["attempt"]>(() => restored?.attempt);
    const pick = createStore<WorkerPick | null>(() => restored?.pick ?? null);
    const target = createStore<string | null>(() => restored?.target ?? null);
    let targetStart = restored?.targetStart;
    const heldTarget = createStore<DraftOwner | null>(() => restored?.targetOwner ?? null);
    const focusRev = createStore<number>(() => 0);
    let subs = 0;
    const gc = () => {
      // One that already took its place stays.
      if (slotsRef.current.get(key)?.slot === slot && subs === 0 && !attempt.getState() && store.getState() === "" && pick.getState() === null && target.getState() === null) {
        slotsRef.current.delete(key);
      }
    };
    const trackSub =
      <T,>(rawSubscribe: StoreApi<T>["subscribe"]): StoreApi<T>["subscribe"] =>
      (listener) => {
        subs += 1;
        const unsub = rawSubscribe(listener);
        return () => {
          unsub();
          subs -= 1;
          gc();
        };
      };
    store.subscribe = trackSub(store.subscribe);
    attempt.subscribe = trackSub(attempt.subscribe);
    pick.subscribe = trackSub(pick.subscribe);
    target.subscribe = trackSub(target.subscribe);
    heldTarget.subscribe = trackSub(heldTarget.subscribe);
    focusRev.subscribe = trackSub(focusRev.subscribe);
    const keepIf = (held: boolean) => {
      if (held) slotsRef.current.set(key, entry);
      else gc();
    };
    const set = (value: string) => {
      if (store.getState() !== value) {
        targetStart = undefined;
        attempt.setState(undefined, true);
        revisions.set(slot, draftRevision(slot) + 1);
        store.setState(value, true);
      }
      keepIf(value !== "");
    };
    const setPick = (next: WorkerPick | null) => {
      if (pick.getState() !== next) pick.setState(next, true);
      keepIf(next !== null);
    };
    const setTarget = (next: string | null, heldFor: DraftOwner | null = null, start?: number) => {
      targetStart = next === ENDED_TARGET ? start : undefined;
      if (heldTarget.getState() !== heldFor) heldTarget.setState(heldFor, true);
      if (target.getState() !== next) target.setState(next, true);
      keepIf(next !== null);
    };
    const claim = (earlier: OwnedDraft) => {
      const joined = joinDrafts(earlier, { text: store.getState(), pick: pick.getState(), target: target.getState() });
      set(joined.text);
      if (joined.attempt) attempt.setState(joined.attempt, true);
      setPick(joined.pick);
      if (target.getState() === null) setTarget(joined.target, joined.targetOwner, joined.targetStart);
    };
    const slot: DraftSlot = {
      attempt,
      store,
      get: () => store.getState(),
      set,
      clearIfMatch: (trimmed: string) => {
        if (store.getState().trim() === trimmed) set("");
      },
      subscribe: (listener: () => void) => store.subscribe(listener),
      pick,
      getPick: () => pick.getState(),
      setPick,
      clearPickIfMatch: (sent) => {
        if (sent !== null && pick.getState() === sent) setPick(null);
      },
      target,
      getTarget: () => target.getState(),
      setTarget: (next, start) => setTarget(next, null, start),
      getTargetStart: () => targetStart,
      clearTargetIfMatch: (sent) => {
        if (sent !== null && target.getState() === sent) setTarget(null);
      },
      heldTarget,
      focusRev,
      restore: (text, workerPick) => {
        claim({ text, pick: workerPick, target: null });
        focusRev.setState(focusRev.getState() + 1, true);
      },
    };
    const entry: DraftEntry = { slot, gc, claim };
    slotsRef.current.set(key, entry);
    return slot;
  }, [persist]);

  useLayoutEffect(
    () => persist ?
      registerDraftSource(() =>
        [...slotsRef.current].map(([key, { slot }]) => {
          const target = slot.getTarget();
          const ownerOf = (of: string) => ownersRef.current?.of(of);
          return [String(key), { text: slot.get(), attempt: slot.attempt?.getState(), pick: slot.getPick(), target, targetStart: slot.getTargetStart(),
            owner: ownerOf(String(key)), targetOwner: slot.heldTarget.getState() ?? (target === null ? undefined : ownerOf(target)) }] as const;
        }),
      ) : undefined,
    [persist],
  );

  // Before the browser paints, so nothing that turns out to have ended is seen.
  useLayoutEffect(() => {
    if (!persist || owners === undefined) return;
    let dropped = dropRestoredDrafts(owners.check);
    for (const [key, { slot, claim }] of [...slotsRef.current]) {
      const waited = takeRestoredDraft(String(key), owners);
      if (waited !== null) claim(waited);
      const target = slot.getTarget();
      const heldFor = slot.heldTarget.getState();
      if (target === null || heldFor === null) continue;
      const stays = owners.check(target, heldFor);
      if (stays !== undefined) slot.setTarget(stays ? target : ENDED_TARGET);
      dropped ||= stays === false;
    }
    if (dropped) rewriteStoredDrafts();
  }, [owners, persist]);

  const retain = useCallback((keep: (key: K) => boolean, keepTarget: (key: string, heldFor: DraftOwner | null) => boolean = () => true) => {
    for (const [key, { slot }] of [...slotsRef.current]) {
      const target = slot.getTarget();
      if (target !== null && !keepTarget(target, slot.heldTarget.getState())) slot.setTarget(ENDED_TARGET);
      if (keep(key)) continue;
      // An open composer still holds this slot, so emptying it is what clears the screen.
      slot.set("");
      slot.attempt?.setState(undefined, true);
      slot.setPick(null);
      slot.setTarget(null);
      slotsRef.current.delete(key);
    }
  }, []);

  return useMemo(() => ({ of, retain }), [of, retain]);
}
