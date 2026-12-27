import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useMemo, useState } from "react";
import { API_PATHS, type CommandsResponse, type ComposerCommand, type FileEntry, type FilesResponse, type WorkerPick } from "../shared/index.ts";
import type { KeyboardEvent } from "react";
import { readJson } from "./client.ts";
import { detectComposerTrigger, insertSelection, rankCommands, removeLeadingCommand, splitPath, startsCommand } from "./composer-trigger.ts";
import { ADD_PROVIDER_LABEL, useModelCatalogs } from "./models.tsx";
import { advanceQueryGeneration, claimQueryTicket, commitQueryTicket, queryGenerationOf, useHubQueryClient } from "./query-client.ts";
import type { SlimeLook } from "../shared/slimes.ts";
import { type WorkerPickLevel, workerPickFromArgs, workerPickRows } from "./worker-pick.ts";

export const FILE_SEARCH_DEBOUNCE_MS = 120;

export interface ComposerSource {
  commands: (signal: AbortSignal) => Promise<ComposerCommand[]>;
  files: (query: string, signal: AbortSignal) => Promise<FilesResponse>;
  hubCommands?: readonly ComposerCommand[];
  targets?: (query: string) => MenuItem[];
}

let nextSourceId = 1;
const sourceIds = new WeakMap<ComposerSource, number>();
function sourceKeyOf(source: ComposerSource | undefined): number {
  if (!source) return 0;
  let id = sourceIds.get(source);
  if (id === undefined) {
    id = nextSourceId++;
    sourceIds.set(source, id);
  }
  return id;
}

export function conversationSource(
  conversationId: number,
  url: (path: string) => string = (path) => path,
  hubCommands?: readonly ComposerCommand[],
): ComposerSource {
  return {
    commands: async (signal) => (await readJson<CommandsResponse>(url(API_PATHS.commands(conversationId)), signal)).commands,
    files: (query, signal) => readJson<FilesResponse>(url(API_PATHS.files(conversationId, query)), signal),
    hubCommands,
  };
}

export const WORKER_ADD_PROVIDER_ID = "worker:vendor:__add_provider__";

export interface MenuItem {
  id: string;
  label: string;
  detail: string;
  insert: string;
  disabled?: boolean;
  look?: SlimeLook;
  targetKey?: string;
  action?: "add_provider";
}

export type MenuKind = "command" | "file" | "target" | WorkerPickLevel;

export interface MenuState {
  kind: MenuKind;
  items: MenuItem[];
  activeIndex: number;
}

const commandItems = (commands: readonly ComposerCommand[]): MenuItem[] =>
  commands.map((c) => ({ id: `command:${c.name}`, label: `/${c.name}`, detail: c.description, insert: `/${c.name}` }));

const fileItems = (entries: FileEntry[]): MenuItem[] =>
  entries.map((e) => {
    const { name, dir } = splitPath(e.path);
    return { id: `file:${e.root}:${e.path}`, label: name, detail: dir, insert: e.insert };
  });

const NO_COMMANDS: readonly ComposerCommand[] = [];

export interface ComposerSuggest {
  menu: MenuState | null;
  waitingForFiles: boolean;
  commands: readonly ComposerCommand[];
  handleKey: (e: KeyboardEvent<HTMLTextAreaElement>) => boolean;
  select: (item: MenuItem) => void;
  highlight: (index: number) => void;
  reopen: () => void;
  openTargets: (start: number | undefined) => void;
  dismiss: () => void;
}

interface FileResults {
  source: ComposerSource;
  start: number | null;
  query: string;
  entries: FileEntry[] | "waiting";
}

function filesFor(results: FileResults | null | undefined, source: ComposerSource | undefined, start: number | null, query: string | null) {
  if (!results || results.source !== source || results.start !== start || query === null) return null;
  if (results.entries === "waiting" || results.query === query) return results.entries;
  if (results.entries.length === 0) return null;
  return start === null ? results.entries : "waiting";
}

interface ComposerSuggestInput {
  source: ComposerSource | undefined;
  value: string;
  cursor: number;
  enabled: boolean;
  guardFileSelection?: boolean;
  onMissingTarget?: ((start: number | undefined) => void) | undefined;
  onReplace: (text: string, cursor: number) => void;
  onPick?: ((pick: WorkerPick, text: string) => void) | undefined;
  onSelectTarget?: ((targetKey: string, text: string, cursor: number) => void) | undefined;
  onManageProviders?: (() => void) | undefined;
}

export function useComposerSuggest({
  source,
  value,
  cursor,
  enabled,
  guardFileSelection = false,
  onMissingTarget,
  onReplace,
  onPick,
  onSelectTarget,
  onManageProviders,
}: ComposerSuggestInput): ComposerSuggest {
  const qc = useHubQueryClient();
  const srcKey = sourceKeyOf(source);
  const [picker, setPicker] = useState<{ text: string; start: number | undefined } | null>(null);
  const detected = useMemo(() => {
    if (!enabled || !source) return null;
    if (!source.targets || picker?.text !== value) return detectComposerTrigger(value, cursor);
    // Opening the chip replaces only a recorded mention, never a word under the current caret.
    const at = picker.start;
    const token = at === undefined ? null : detectComposerTrigger(value, at + 1);
    return token?.kind === "file" && token.start === at ? token : { kind: "file" as const, query: "", start: 0, end: 0 };
  }, [enabled, source, value, cursor, picker]);

  const [dismissed, setDismissed] = useState<string | null>(null);
  const detectedKey = detected === null ? null : `${detected.kind}:${detected.start}`;
  const trigger = detected !== null && detectedKey !== dismissed ? detected : null;
  useLayoutEffect(() => {
    if (picker && (!trigger || picker.text !== value)) setPicker(null);
  }, [picker, trigger, value]);
  const resetDismissal = enabled || onMissingTarget === undefined;
  useEffect(() => {
    if (resetDismissal && detected === null) setDismissed(null);
  }, [detected, resetDismissal]);

  const commandOpen = trigger?.kind === "command" && source !== undefined;
  const leadingSlash = enabled && source !== undefined && startsCommand(value);
  const hubCommands = source?.hubCommands ?? NO_COMMANDS;
  const hasHub = hubCommands.length > 0;
  const catalogs = useModelCatalogs(hasHub && (trigger?.kind === "command" || trigger?.kind === "worker"));
  const { data: commands = null } = useQuery(
    {
      queryKey: ["composer-commands", srcKey] as const,
      queryFn: async ({ signal }) => {
        try {
          const list = await source!.commands(signal);
          return { source: source!, list };
        } catch {
          return null;
        }
      },
      enabled: commandOpen || leadingSlash,
      staleTime: 0,
      placeholderData: keepPreviousData,
    },
    qc,
  );

  const filesKey = useMemo(() => ["composer-files", srcKey] as const, [srcKey]);
  const { data: results = null } = useQuery<FileResults | null>(
    {
      queryKey: filesKey,
      queryFn: () => null,
      enabled: false,
      ...(guardFileSelection && { gcTime: 0 }),
    },
    qc,
  );
  const fileQuery = trigger?.kind === "file" && source?.targets === undefined ? trigger.query : null;
  const start = guardFileSelection && trigger?.kind === "file" ? trigger.start : null;
  const files = filesFor(results, source, start, fileQuery);
  const waitingForFiles = files === "waiting";
  useLayoutEffect(() => {
    const owner = `composer-files:${srcKey}`;
    const previous = qc.getQueryData<FileResults | null>(filesKey);
    if (previous && (guardFileSelection || fileQuery === null)) {
      const waiting = filesFor(previous, source, start, fileQuery) === "waiting";
      if (!waiting || previous.entries !== "waiting") {
        advanceQueryGeneration(qc, owner);
        qc.setQueryData<FileResults | null>(filesKey, waiting ? { ...previous, entries: "waiting" } : null);
      }
    }
    if (fileQuery === null || !source) return;
    const ticket = claimQueryTicket(qc, owner);
    const abort = new AbortController();
    const publish = (entries: FileEntry[] | null) => {
      if (abort.signal.aborted || !commitQueryTicket(qc, owner, ticket)) return;
      qc.setQueryData<FileResults | null>(filesKey, entries ? { source, start, query: fileQuery, entries } : null);
    };
    const timer = setTimeout(() => {
      if (queryGenerationOf(qc, owner).latest !== ticket) return;
      // A cancelled request for the same word may still be in flight.
      const key = ["composer-files-search", srcKey, fileQuery] as const;
      void qc
        .fetchQuery({
          queryKey: guardFileSelection ? [...key, ticket] : key,
          queryFn: () => source.files(fileQuery, abort.signal),
          staleTime: 0,
          gcTime: 0,
        })
        .then((result) => publish(result.entries), () => publish(null));
    }, FILE_SEARCH_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      abort.abort();
    };
  }, [fileQuery, source, srcKey, filesKey, qc, guardFileSelection, start]);

  const vendorCommands = commands !== null && commands.source === source ? commands.list : null;
  const allCommands = useMemo((): readonly ComposerCommand[] => {
    if (!hasHub) return vendorCommands ?? [];
    if (vendorCommands === null) return hubCommands;
    const names = new Set(hubCommands.map((c) => c.name));
    return [...hubCommands, ...vendorCommands.filter((c) => !names.has(c.name))];
  }, [hasHub, hubCommands, vendorCommands]);

  const content = useMemo((): { kind: MenuKind; items: MenuItem[] } | null => {
    if (trigger === null || source === undefined) return null;
    if (trigger.kind === "command") {
      if (allCommands.length === 0) return null;
      return { kind: "command", items: commandItems(rankCommands(allCommands, trigger.query)) };
    }
    if (trigger.kind === "worker") {
      if (!hasHub) return null;
      const rows = workerPickRows(catalogs, trigger.args, trigger.query);
      if (rows === null) return null;
      if (rows.level === "vendor" && onManageProviders !== undefined) {
        return {
          kind: rows.level,
          items: [
            ...rows.items,
            { id: WORKER_ADD_PROVIDER_ID, label: ADD_PROVIDER_LABEL, detail: "", insert: "", action: "add_provider" },
          ],
        };
      }
      return { kind: rows.level, items: rows.items };
    }
    if (source.targets !== undefined) {
      return { kind: "target", items: source.targets(trigger.query) };
    }
    return Array.isArray(files) ? { kind: "file", items: fileItems(files) } : null;
  }, [trigger, source, allCommands, hasHub, catalogs, files, onManageProviders]);

  const menuKey = trigger === null ? "" : `${trigger.kind}:${trigger.start}:${trigger.query}`;
  const [picked, setPicked] = useState({ key: "", index: 0, id: "" });
  const items = content?.items ?? [];
  const count = items.length;
  const enabledFrom = (from: number, step: 1 | -1): number => {
    for (let i = 0; i < count; i++) {
      const index = (((from + step * i) % count) + count) % count;
      if (!items[index]!.disabled) return index;
    }
    return -1;
  };
  const pin = content?.kind === "target" && onMissingTarget !== undefined;
  const pinned = pin && picked.key === menuKey;
  const activeIndex = pinned ? items.findIndex((item) => item.id === picked.id && !item.disabled)
    : count === 0 ? 0 : enabledFrom(picked.key === menuKey ? Math.min(picked.index, count - 1) : 0, 1);
  const first = items[activeIndex]?.id;
  useLayoutEffect(() => {
    if (pinned && activeIndex < 0 && trigger) {
      setDismissed(detectedKey);
      onMissingTarget?.(trigger.end > trigger.start ? trigger.start : undefined);
    }
    if (pin && !pinned && first) setPicked({ key: menuKey, index: activeIndex, id: first });
    if (!pin && picked.id) setPicked({ key: "", index: 0, id: "" });
  }, [pin, pinned, first, menuKey, activeIndex, picked.id, detectedKey, onMissingTarget, trigger]);

  const highlight = (index: number) => {
    const item = items[index];
    if (item && !item.disabled) setPicked({ key: menuKey, index, id: pin ? item.id : "" });
  };

  const select = (item: MenuItem) => {
    if (trigger === null || item.disabled || (guardFileSelection && trigger.kind === "file" && !items.includes(item))) return;
    if (item.action === "add_provider") {
      const rest = removeLeadingCommand(value, trigger.end);
      onReplace(rest, 0);
      onManageProviders?.();
      return;
    }
    if (trigger.kind === "file" && item.targetKey !== undefined && onSelectTarget) {
      const before = value.slice(0, trigger.start);
      const after = value.slice(trigger.end);
      setPicker(null);
      const trimmedAfter = before === "" && trigger.end > 0 ? after.replace(/^ /, "") : after;
      onSelectTarget(item.targetKey, before + trimmedAfter, before.length);
      return;
    }
    if (trigger.kind === "worker" && onPick) {
      const args = [...trigger.args, item.insert];
      const pick = workerPickFromArgs(args, catalogs);
      if (pick !== null && workerPickRows(catalogs, args, "") === null) {
        onPick(pick, removeLeadingCommand(value, trigger.end));
        return;
      }
    }
    const next = insertSelection(value, trigger, item.insert);
    onReplace(next.text, next.cursor);
  };

  const handleKey = (e: KeyboardEvent<HTMLTextAreaElement>): boolean => {
    // Ignore keys during IME composition; some browsers report keyCode 229 there.
    if ((!content && !waitingForFiles) || e.nativeEvent.isComposing || e.keyCode === 229) return false;
    if (e.key === "Escape") {
      if (detectedKey !== null) setDismissed(detectedKey);
      e.stopPropagation();
      return true;
    }
    if (e.shiftKey || e.altKey || e.ctrlKey || e.metaKey) return false;
    if (waitingForFiles) return e.key === "Enter" || e.key === "Tab";
    if (count === 0) return false;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      if (activeIndex >= 0) highlight(enabledFrom(activeIndex + (e.key === "ArrowDown" ? 1 : -1), e.key === "ArrowDown" ? 1 : -1));
      return true;
    }
    if (e.key === "Enter" || e.key === "Tab") {
      if (guardFileSelection && content?.kind === "file" && e.repeat) return true;
      if (activeIndex >= 0) select(items[activeIndex]!);
      return true;
    }
    return false;
  };

  return {
    menu: content === null ? null : { ...content, activeIndex },
    waitingForFiles,
    commands: allCommands,
    handleKey,
    select,
    highlight,
    reopen: () => setDismissed(null),
    openTargets: (start) => {
      setDismissed(null);
      setPicker({ text: value, start });
    },
    dismiss: () => {
      if (detectedKey !== null) setDismissed(detectedKey);
    },
  };
}
