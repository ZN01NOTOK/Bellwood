import {
  AUTO_RELOAD_DRAFT_TTL_MS,
  AUTO_RELOAD_MAX_DRAFT_BYTES,
  AUTO_RELOAD_MAX_DRAFTS,
  AUTO_RELOAD_RECHECK_MS,
  isAgentVendor,
  type WorkerPick,
} from "../shared/index.ts";
import { fitsStart } from "./desktop-start.ts";
import { holdsLeaving } from "./leave-checks.ts";
import { ENDED_TARGET, storedOwner, type DraftOwner, type DraftOwners } from "./draft-owners.ts";
import { byteLength } from "./format.ts";

export const DRAFTS_STORAGE_KEY = "agent-hub:drafts:v1";

const OPEN_DIALOG_SELECTOR = '[role="dialog"]:not([data-state="closed"]), [role="alertdialog"]:not([data-state="closed"])';

export interface DraftValue {
  attempt?: { id: string; files: boolean } | undefined;
  text: string;
  pick: WorkerPick | null;
  target: string | null;
}

/** A draft with whom it was written for. The target can belong to another project than the composer does. */
export interface OwnedDraft extends DraftValue {
  owner?: DraftOwner;
  targetOwner?: DraftOwner;
  /** The original @ in this exact text when a highlighted project disappeared. */
  targetStart?: number;
}

interface StoredDraft extends OwnedDraft {
  key: string;
  savedAt: number;
}

export type DraftSource = () => Iterable<readonly [string, OwnedDraft]>;

let pendingUploads = 0;
let composing = false;

export function trackUpload(result: Promise<unknown>): void {
  pendingUploads += 1;
  void result.then(
    () => (pendingUploads -= 1),
    () => (pendingUploads -= 1),
  );
}

const sources = new Set<DraftSource>();
/** Drafts no composer took back yet, the latest first. A key has several when text was typed while an earlier draft waited. */
let restored: StoredDraft[] | null = null;

function storage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.sessionStorage;
  } catch {
    return null;
  }
}

function validPick(raw: unknown): WorkerPick | null | undefined {
  if (raw === null) return null;
  if (typeof raw !== "object") return undefined;
  const { vendor, model, effort } = raw as Record<string, unknown>;
  if (!isAgentVendor(vendor)) return undefined;
  if (model !== null && typeof model !== "string") return undefined;
  if (effort !== null && typeof effort !== "string") return undefined;
  return { vendor, model, effort };
}

const NO_DRAFT: DraftValue = { text: "", pick: null, target: null };
const isEmptyDraft = ({ text, pick, target, attempt }: DraftValue) => !attempt && text === "" && pick === null && target === null;

/** A draft the way a page takes it back, or null when it would not. */
function readDraft(raw: unknown, now: number): StoredDraft | null {
  if (typeof raw !== "object" || raw === null) return null;
  const item = raw as Record<string, unknown>;
  const { key, text, savedAt } = item;
  const rawAttempt = item.attempt as DraftValue["attempt"];
  const attempt = typeof key === "string" && key.startsWith("side-chat:") && typeof rawAttempt?.id === "string" && /^[a-z0-9-]+$/i.test(rawAttempt.id) && typeof rawAttempt.files === "boolean"
    ? { id: rawAttempt.id, files: rawAttempt.files } : undefined;
  const pick = validPick(item.pick);
  const target = item.target ?? null;
  if (typeof key !== "string" || typeof text !== "string" || typeof savedAt !== "number" || pick === undefined) return null;
  if (target !== null && typeof target !== "string") return null;
  if (now - savedAt > AUTO_RELOAD_DRAFT_TTL_MS || isEmptyDraft({ text, pick, target, attempt })) return null;
  const start = item.targetStart;
  const range = target === ENDED_TARGET && typeof start === "number" && Number.isSafeInteger(start) && text[start] === "@" ? { targetStart: start } : {};
  return { key, text, pick, target, savedAt, attempt, ...range, owner: storedOwner(item.owner), targetOwner: storedOwner(item.targetOwner) };
}

function readDrafts(store: Storage, now: number): StoredDraft[] {
  const drafts: StoredDraft[] = [];
  const raw = store.getItem(DRAFTS_STORAGE_KEY);
  if (raw === null) return drafts;
  const parsed = JSON.parse(raw) as { drafts?: unknown };
  let bytes = 0;
  for (const item of Array.isArray(parsed.drafts) ? parsed.drafts.slice(0, AUTO_RELOAD_MAX_DRAFTS) : []) {
    const draft = readDraft(item, now);
    if (draft === null) continue;
    const size = byteLength(JSON.stringify(draft));
    if (bytes + size > AUTO_RELOAD_MAX_DRAFT_BYTES) continue;
    bytes += size;
    drafts.push(draft);
  }
  return drafts;
}

function loadRestored(now: number): StoredDraft[] {
  const store = storage();
  if (store === null) return [];
  let drafts: StoredDraft[];
  try {
    drafts = readDrafts(store, now);
  } catch {
    store.removeItem(DRAFTS_STORAGE_KEY);
    return [];
  }
  try {
    writeDrafts(store, drafts);
  } catch {
    // Written back a little longer than it was stored, it may not fit. The stored copy still holds all of these.
  }
  return drafts;
}

function restoredDrafts(now = Date.now()): StoredDraft[] {
  restored ??= loadRestored(now);
  return restored;
}

function writeDrafts(store: Storage, drafts: StoredDraft[]): void {
  if (drafts.length === 0) store.removeItem(DRAFTS_STORAGE_KEY);
  else store.setItem(DRAFTS_STORAGE_KEY, JSON.stringify({ drafts }));
}

/** Hands over what is known to belong here; until then it waits. `targetOwner` is set while its target still has to. */
export function takeRestoredDraft(key: string, owners?: DraftOwners): OwnedDraft | null {
  const all = restoredDrafts();
  const taken = all.filter((draft) => draft.key === key && (owners === undefined || owners.check(key, draft.owner ?? {}) === true));
  if (taken.length === 0) return null;
  restored = all.filter((draft) => !taken.includes(draft));
  const fresh = taken.filter(({ savedAt }) => Date.now() - savedAt <= AUTO_RELOAD_DRAFT_TTL_MS);
  if (fresh.length === 0) return null;
  const { text, pick, target, attempt, targetStart, targetOwner = {} } = fresh.reduceRight<OwnedDraft>(joinDrafts, NO_DRAFT);
  const sure = target === null || owners === undefined || owners.check(target, targetOwner) === true;
  return { text, pick, target, attempt, targetStart, ...(sure ? {} : { targetOwner }) };
}

/** Drops waiting drafts that `stays` rules out, and whom their targets were picked for. Returns whether there were any. */
export function dropRestoredDrafts(stays: (key: string, owner: DraftOwner) => boolean | undefined): boolean {
  const all = restoredDrafts();
  restored = all.flatMap((draft) => {
    const { key, owner = {}, target, targetOwner = {} } = draft;
    if (stays(key, owner) === false) return [];
    const ended = target !== null && stays(target, targetOwner) === false;
    return [ended ? { ...draft, target: ENDED_TARGET, targetOwner: {} } : draft];
  });
  return restored.length !== all.length || restored.some((draft, i) => draft !== all[i]);
}

/** What is stored still holds drafts that a composer took back or that were dropped since. */
export function rewriteStoredDrafts(): void {
  if (storage()?.getItem(DRAFTS_STORAGE_KEY) != null) saveDrafts();
}

/** What was typed before a draft came back stays below it. */
export function joinDrafts(earlier: OwnedDraft, current: OwnedDraft): OwnedDraft {
  const text = earlier.text === "" || current.text === earlier.text ? current.text : current.text.trim() === "" ? earlier.text : `${earlier.text}\n${current.text}`;
  const source = current.target === null ? earlier : current;
  return { text, attempt: earlier.text === text ? earlier.attempt ?? current.attempt : current.text === text ? current.attempt : undefined, pick: current.pick ?? earlier.pick, target: source.target, targetOwner: source.targetOwner,
    targetStart: source.text === text ? source.targetStart : undefined };
}

export function registerDraftSource(source: DraftSource): () => void {
  sources.add(source);
  return () => sources.delete(source);
}

function currentDrafts(now: number): StoredDraft[] {
  const waiting = restoredDrafts(now).filter(({ savedAt }) => now - savedAt <= AUTO_RELOAD_DRAFT_TTL_MS);
  const typed = new Map<string, StoredDraft>();
  for (const source of sources) {
    for (const [key, value] of source()) if (!isEmptyDraft(value)) typed.set(key, { key, ...value, savedAt: now });
  }
  // Apart from what waits: as one draft, both would go by the owner and the age of only one of them.
  return [...typed.values(), ...waiting].sort((a, b) => b.savedAt - a.savedAt);
}

export function saveDrafts(now = Date.now()): void {
  const store = storage();
  if (store === null) return;
  const kept: StoredDraft[] = [];
  let bytes = 0;
  for (const draft of currentDrafts(now)) {
    if (kept.length >= AUTO_RELOAD_MAX_DRAFTS) break;
    const size = byteLength(JSON.stringify(draft));
    if (bytes + size > AUTO_RELOAD_MAX_DRAFT_BYTES) continue;
    bytes += size;
    kept.push(draft);
  }
  try {
    writeDrafts(store, kept);
  } catch {
  }
}

/** Saves the drafts and reads them the way the next page will. False when any would be missing there, or an older one would stand in. */
export function saveEveryDraft(now = Date.now()): boolean {
  saveDrafts(now);
  const expected = currentDrafts(now).map((draft) => JSON.stringify(readDraft(draft, now)));
  const store = storage();
  if (store === null) return expected.length === 0;
  try {
    const found = readDrafts(store, now).map((draft) => JSON.stringify(draft));
    return found.length === expected.length && expected.every((draft) => found.includes(draft));
  } catch {
    return false;
  }
}

export interface AutoReloadEnv {
  isStreaming: () => boolean;
  hasOpenDialog?: () => boolean;
  isUploading?: () => boolean;
  isComposing?: () => boolean;
  saveDrafts?: () => boolean;
  reload?: () => void;
  recheckMs?: number;
}

export interface AutoReloader {
  observeBoot(bootId: string | undefined): void;
  dispose(): void;
}

function hasOpenDialog(): boolean {
  return typeof document !== "undefined" && document.querySelector(OPEN_DIALOG_SELECTOR) !== null;
}

export function canReloadAutomatically(): boolean {
  return fitsStart() && !holdsLeaving("unsaved") && !holdsLeaving("files") && !holdsLeaving("reading") && !holdsLeaving("sending") && !holdsLeaving("sign-in");
}

export function createAutoReloader(env: AutoReloadEnv): AutoReloader {
  const recheckMs = env.recheckMs ?? AUTO_RELOAD_RECHECK_MS;
  const dialogOpen = env.hasOpenDialog ?? hasOpenDialog;
  const uploading = env.isUploading ?? (() => pendingUploads > 0);
  const isComposing = env.isComposing ?? (() => composing);
  const save = env.saveDrafts ?? saveEveryDraft;
  const reload = env.reload ?? (() => window.location.reload());
  let firstBootId: string | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending = false;

  const attempt = () => {
    timer = undefined;
    if (!canReloadAutomatically() || env.isStreaming() || dialogOpen() || uploading() || isComposing() || !save()) {
      timer = setTimeout(attempt, recheckMs);
      return;
    }
    reload();
  };

  return {
    observeBoot(bootId) {
      if (bootId === undefined || bootId === "") return;
      if (firstBootId === null) {
        firstBootId = bootId;
        return;
      }
      if (bootId === firstBootId || pending) return;
      pending = true;
      attempt();
    },
    dispose() {
      clearTimeout(timer);
      timer = undefined;
      pending = false;
    },
  };
}

let installed = false;

export function installAutoReloadListeners(): void {
  if (installed || typeof window === "undefined") return;
  installed = true;
  document.addEventListener("compositionstart", () => (composing = true), true);
  document.addEventListener("compositionend", () => (composing = false), true);
  window.addEventListener("pagehide", () => saveDrafts());
}

export function resetAutoReloadForTests(): void {
  pendingUploads = 0;
  composing = false;
  sources.clear();
  restored = null;
}
