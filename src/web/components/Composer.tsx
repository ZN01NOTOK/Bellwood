import { BusyDraftSideChatButton } from "./SideChatTriggers.tsx";
import { canMoveDraftToSideChat } from "../side-chat-selectors.ts";
import { StatusShimmer } from "./StatusShimmer.tsx";
import { isStagedImageFile, stagedPreviewFileOf } from "../staged-preview.ts";
import { ArrowUp, CircleAlert, FileText, ImageOff, Info, Plus, Square, Video, X } from "../ui/icons.ts";
import { ArrowUp as TargetArrowUp, ChevronDown as TargetChevronDown } from "../ui/target-icons.ts";
import { memo, useEffect, useEffectEvent, useId, useLayoutEffect, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { useStore } from "zustand";
import { MAX_MESSAGE_BYTES, previewKindOf, sentFileMime, type WorkerPick } from "../../shared/index.ts";
import { type ComposerSource, useComposerSuggest } from "../composer-suggest.ts";
import { leadingCommandEnd, WORKER_COMMAND } from "../composer-trigger.ts";
import { NATIVE_MULTILINE_SIZING, useComposerSoftWrap } from "../composer-layout.ts";
import { byteLength, errorLine, errorTitle } from "../format.ts";
import { cn } from "../lib/utils.ts";
import { COMPOSER_MAX_HEIGHT_PX } from "../limits.ts";
import { useMobileShell } from "../shell-layout.ts";
import { formatBytes, readDropped, useNoticeAutoHide, type ComposerNotice, type DraftSlot, type StagedFiles } from "../upload.ts";
import { Button } from "../ui/button.tsx";
import { Loader as TargetLoader } from "../ui/loader.tsx";
import { TruncatedText } from "../ui/truncated-text.tsx";
import type { ButtonEvents } from "../use-press-guard.ts";
import type { StopControl } from "../useStop.ts";
import { ComposerCommandMirror } from "./ComposerCommandMirror.tsx";
import { ComposerMenu, optionId } from "./ComposerMenu.tsx";
import { ImageLightbox } from "./ImageLightbox.tsx";
import { AgentPickLabel, useWorkerPickLabels, workerPickFullLabel } from "./WorkerPickTag.tsx";

const POINTER_FINE = "(pointer: fine)";
const POINTER_COARSE = "(pointer: coarse)";
const pointerMatches = (query: string, fallback: boolean) => (typeof window.matchMedia === "function" ? window.matchMedia(query).matches : fallback);

const OPEN_OVERLAY_SELECTOR = [
  '[data-slot="dialog-content"]:not([data-state="closed"])',
  '[data-slot="popover-content"]:not([data-state="closed"])',
  '[data-slot="drawer-content"]:not([data-state="closed"])',
  '[role="dialog"]:not([data-state="closed"])',
  '[role="alertdialog"]:not([data-state="closed"])',
].join(", ");

function hasOpenOverlay(): boolean {
  return document.querySelector(OPEN_OVERLAY_SELECTOR) !== null;
}

function isOtherEditable(target: EventTarget | null, ownTextarea: HTMLTextAreaElement | null): boolean {
  if (!(target instanceof HTMLElement) || target === ownTextarea) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  if (tag === "TEXTAREA" || tag === "SELECT") return true;
  if (tag === "INPUT") {
    const type = (target as HTMLInputElement).type;
    return type !== "button" && type !== "checkbox" && type !== "radio" && type !== "file" && type !== "submit" && type !== "reset";
  }
  return false;
}

const FRAME_CLASS = "composer-frame bg-background";

// The draft always spans the top row; + sits under its first letter and Send or Stop at the end of the row below. Only the
// sizing differs once the draft wraps: one fixed line, then the browser's own content sizing up to the height cap.
const ROW_CLASS = "@container relative grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-y-0.5 px-2 pt-1 pb-2";
const STATUS_CLASS = "col-start-2 row-start-2 @max-[32rem]:col-span-3 @max-[32rem]:row-start-3";
const TEXT_TYPE = "px-3 leading-6";
// The stable gutter keeps the textarea and its overflow-hidden mirrors at one wrap width once the textarea starts scrolling.
const TEXT_METRICS = `block min-h-10 w-full min-w-0 pt-2.5 pb-1.5 pointer-coarse:pt-3 pointer-coarse:pb-2 [scrollbar-gutter:stable] ${TEXT_TYPE}`;
// WebKit repaints only the cleared text's old rect when the placeholder returns; restyling on :placeholder-shown repaints all of it.
const TEXTAREA_CLASS =
  `${TEXT_METRICS} resize-none bg-transparent caret-foreground outline-none placeholder-shown:text-muted-foreground placeholder:text-muted-foreground disabled:text-disabled-foreground disabled:placeholder:text-disabled-foreground`;
const MIRROR_CLASS = `composer-text-measure ${TEXT_METRICS} invisible overflow-hidden whitespace-pre-wrap [overflow-wrap:break-word]`;
const TEXT_LIMIT = { maxHeight: COMPOSER_MAX_HEIGHT_PX };
const TEXT_CELL = "col-start-1 col-end-4 row-start-1 row-end-2";
const COMMAND_MIRROR_CLASS = `${TEXT_METRICS} ${TEXT_CELL}`;
const SINGLE_ROW_HEIGHT_CLASS = "h-10 pointer-coarse:h-11";
const ATTACH_CLASS = "col-start-1 row-start-2 size-8 text-foreground";
const ACTIONS_CLASS = "composer-actions flex min-w-0 items-center gap-2 justify-self-end col-start-3 row-start-2";
const SEND_SIZE = "size-8";

function StopButton({ stop }: { stop: StopControl }) {
  return (
    <Button variant="send" size="icon" aria-label="Stop" disabled={stop.stopping} onClick={stop.onStop} className={SEND_SIZE}>
      <Square className="size-3 fill-current" aria-hidden="true" />
    </Button>
  );
}

function StagedImage({ item, busy, remove }: {
  item: StagedFiles["files"][number]; busy: boolean; remove: () => void;
}) {
  const [viewing, setViewing] = useState(false);
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const preview = stagedPreviewFileOf(item);
  const failed = !preview || failedUrl === preview.url;
  return (
    <li className={cn("flex max-w-full gap-1", failed ? "items-center rounded-xs bg-danger-soft py-1 pr-1 pl-3" : "items-start rounded-sm bg-bubble-me p-1")}>
      <button type="button" className={cn("touch-target cursor-pointer rounded-sm focus-visible:outline-2 focus-visible:outline-border-focus",
        failed ? "flex min-w-0 items-center gap-1.5 px-2 py-1 text-minor text-danger" : "size-14 overflow-hidden rounded-xs")}
        aria-label={`Preview ${item.file.name}`} title={item.file.name} disabled={!preview}
        onClick={() => setViewing(true)}>
        {failed ? <><ImageOff className="size-4 shrink-0" /><span title={item.file.name} className="min-w-0 truncate">{item.file.name}</span><span className="shrink-0">Can't preview</span></> :
          <><span className="sr-only">{item.file.name}</span><img src={preview.url} alt={item.file.name} className="size-full object-cover" onError={() => setFailedUrl(preview.url)} /></>}
      </button>
      <button type="button" aria-label={`Remove ${item.file.name}`} disabled={busy} onClick={remove}
        className={CHIP_CLOSE_CLASS}>
        <X className="size-3.5" />
      </button>
      {viewing && preview && <ImageLightbox file={preview} open onOpenChange={setViewing} />}
    </li>
  );
}

function ComposerChips({
  leadingChip,
  workerPick,
  files,
  disabled,
  busy,
  onEditPick,
  onRemovePick,
  onRemoveFile,
}: {
  leadingChip: React.ReactNode;
  workerPick: WorkerPick | null;
  files: StagedFiles["files"];
  disabled: boolean;
  busy: boolean;
  onEditPick: () => void;
  onRemovePick: () => void;
  onRemoveFile: (key: string) => void;
}) {
  return (
    <ul aria-label="Files to send" className="composer-chips flex flex-wrap items-center gap-2 px-5 pt-3">
      {leadingChip}
      {workerPick !== null && (
        <WorkerPickChip pick={workerPick} disabled={busy || disabled} onEdit={onEditPick} onRemove={onRemovePick} />
      )}
      {files.map(item => {
        const { key, file } = item;
        if (isStagedImageFile(file)) return <StagedImage key={key} item={item} busy={busy} remove={() => onRemoveFile(key)} />;
        const FileIcon = previewKindOf(file.name, sentFileMime(file.name)) === "video" ? Video : FileText;
        return (
          <li key={key} className="flex max-w-full items-center gap-2 rounded-xs bg-panel py-1 pr-1 pl-3 text-minor">
            <FileIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span className="min-w-0 truncate" title={file.name}>{file.name}</span>
            <span className="shrink-0 text-xs text-muted-foreground">{formatBytes(file.size)}</span>
            <button type="button" aria-label={`Remove ${file.name}`} disabled={busy} className={CHIP_CLOSE_CLASS} onClick={() => onRemoveFile(key)}>
              <X className="size-3.5" aria-hidden="true" />
            </button>
          </li>
        );
      })}
    </ul>
  );
}

const CHIP_CLOSE_CLASS =
  "touch-target flex size-6 shrink-0 cursor-pointer items-center justify-center text-muted-foreground transition-colors hover:bg-hover hover:text-foreground focus-visible:outline-2 focus-visible:outline-border-focus focus-visible:outline-offset-[-2px] disabled:cursor-default disabled:text-disabled-foreground disabled:hover:bg-transparent disabled:hover:text-disabled-foreground";

const keepFocus = (e: { preventDefault: () => void }) => e.preventDefault();

function WorkerPickChip({ pick, disabled, onEdit, onRemove }: { pick: WorkerPick; disabled: boolean; onEdit: () => void; onRemove: () => void }) {
  const labels = useWorkerPickLabels(pick);
  const fullLabel = workerPickFullLabel(labels, pick);
  return (
    <li className="flex max-w-full items-center gap-2 rounded-xs bg-panel py-1 pr-1 pl-2 text-minor">
      <span className="shrink-0 text-xs text-muted-foreground">Workers</span>
      <button
        type="button"
        aria-label={`Worker model: ${fullLabel}`}
        title={fullLabel}
        disabled={disabled}
        className="touch-target flex min-w-0 cursor-pointer items-center focus-visible:outline-2 focus-visible:outline-border-focus disabled:cursor-default"
        onPointerDown={keepFocus}
        onMouseDown={keepFocus}
        onClick={onEdit}
      >
        <AgentPickLabel labels={labels} pick={pick} />
      </button>
      <button type="button" aria-label="Remove" disabled={disabled} className={CHIP_CLOSE_CLASS} onPointerDown={keepFocus} onMouseDown={keepFocus} onClick={onRemove}>
        <X className="size-3.5" aria-hidden="true" />
      </button>
    </li>
  );
}

function ComposerStatus({ notice, hasFiles, onDismiss }: { notice: ComposerNotice; hasFiles: boolean; onDismiss: (() => void) | undefined }) {
  const line = errorLine(notice.message);
  const title = errorTitle(notice.message) ?? line;
  const failed = notice.kind === "failed";
  const Icon = failed ? CircleAlert : Info;
  return (
    <div
      role="alert"
      title={title}
      className={cn("flex min-w-0 items-center gap-1.5 px-2 text-minor",
        failed && hasFiles ? "col-span-3 row-start-3" : STATUS_CLASS,
        failed ? "text-danger" : "text-muted-foreground")}
    >
      <Icon className="size-3 shrink-0" aria-hidden="true" />
      <span className="min-w-0 flex-1 line-clamp-3 [overflow-wrap:anywhere]" title={title}>{line}</span>
      {onDismiss && <button type="button" aria-label="Dismiss" className={CHIP_CLOSE_CLASS} onClick={onDismiss}>
        <X className="size-3" aria-hidden="true" />
      </button>}
    </div>
  );
}

function ComposerAttachButton({ disabled, owner, onFiles }: { disabled: boolean; owner: string; onFiles: (files: File[]) => void }) {
  const picker = useRef<HTMLInputElement>(null);
  return (
    <>
      {/* A file dialog answers the input it was opened from, so the next owner needs one of its own. */}
      <input
        key={owner}
        ref={picker}
        type="file"
        multiple
        hidden
        aria-label="Choose files"
        onChange={(e) => {
          onFiles(Array.from(e.target.files ?? []));
          e.target.value = "";
        }}
      />
      <Button variant="ghost" size="icon" aria-label="Add files" disabled={disabled} onClick={() => picker.current?.click()} className={ATTACH_CLASS}>
        <Plus className="size-4" strokeWidth={1.75} aria-hidden="true" />
      </Button>
    </>
  );
}

function ComposerActions({
  trailingAction,
  mobileMove,
  hasContent,
  disabled,
  canSend,
  picking,
  showStop,
  stop,
  bounce,
  onSubmit,
}: {
  trailingAction: React.ReactNode;
  mobileMove: { pmBusy: boolean; openCount: number; move: () => void } | undefined;
  hasContent: boolean;
  disabled: boolean;
  canSend: boolean;
  picking: boolean;
  showStop: boolean;
  stop: StopControl | undefined;
  bounce: boolean;
  onSubmit: () => void;
}) {
  return (
    <div className={ACTIONS_CLASS}>
      {trailingAction}
      {mobileMove && (
        <BusyDraftSideChatButton
          visible={canMoveDraftToSideChat({ pmBusy: mobileMove.pmBusy, hasDraft: hasContent, archived: false, readOnly: disabled, openSideChatCount: mobileMove.openCount })}
          disabled={!canSend || picking}
          onMoveDraftToSideChat={mobileMove.move}
        />
      )}
      {showStop && stop !== undefined ? (
        <StopButton stop={stop} />
      ) : (
        <Button
          variant="send"
          size="icon"
          aria-label="Send"
          disabled={!canSend || picking}
          onClick={onSubmit}
          className={cn(SEND_SIZE, bounce && "composer-send-bounce")}
        >
          <ArrowUp className="size-4" strokeWidth={1.75} aria-hidden="true" />
        </Button>
      )}
    </div>
  );
}

function useComposerTabFocus(ref: React.RefObject<HTMLTextAreaElement | null>) {
  useEffect(() => {
    const input = ref.current;
    if (!input?.closest('[data-shell="desktop"]')) return;
    const controller = new AbortController();
    const { signal } = controller;
    const clear = () => input.removeAttribute("data-tab-focus");
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Tab" || !event.isTrusted || event.target === input || event.defaultPrevented) return;
      if (event.altKey || event.ctrlKey || event.metaKey || event.isComposing || event.keyCode === 229) return;
      // Textareas also match :focus-visible on click. Only follow this Tab's default focus transfer.
      const onFocus = (focus: FocusEvent) => {
        if (focus.target === input && focus.relatedTarget === event.target && !event.defaultPrevented) {
          input.setAttribute("data-tab-focus", "");
        }
      };
      document.addEventListener("focusin", onFocus, { once: true, capture: true, signal });
      setTimeout(() => document.removeEventListener("focusin", onFocus, true));
    };
    window.addEventListener("keydown", onKeyDown, { signal });
    input.addEventListener("blur", clear, { signal });
    input.addEventListener("pointerdown", clear, { signal });
    return () => controller.abort();
  }, [ref]);
}

function useComposerGlobalEscape({
  disabled,
  composing,
  ownTextarea,
  menuOpen,
  dismissMenu,
  stop,
  onRewind,
}: {
  disabled: boolean;
  composing: boolean;
  ownTextarea: React.RefObject<HTMLTextAreaElement | null>;
  menuOpen: boolean;
  dismissMenu: () => void;
  stop: StopControl | undefined;
  onRewind: ((stopping: boolean) => boolean) | undefined;
}) {
  const handleGlobalKeyDown = useEffectEvent((e: KeyboardEvent) => {
    if (disabled || e.key !== "Escape" || e.defaultPrevented || e.repeat) return;
    if (composing || e.isComposing || e.keyCode === 229) return;
    if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    if (e.target instanceof Node && !document.contains(e.target)) return;
    if (document.activeElement?.closest("[data-terminal-pane]") || hasOpenOverlay() || isOtherEditable(e.target, ownTextarea.current)) return;
    if (menuOpen) {
      e.preventDefault();
      dismissMenu();
      return;
    }
    const canStop = stop?.canStop ?? (stop !== undefined && stop.busy && !stop.stopping);
    if (canStop) {
      e.preventDefault();
      stop!.onStop();
      return;
    }
    if (onRewind?.(stop?.stopping ?? false)) {
      e.preventDefault();
    }
  });
  useEffect(() => {
    window.addEventListener("keydown", handleGlobalKeyDown);
    return () => window.removeEventListener("keydown", handleGlobalKeyDown);
  }, []);
}

export interface ComposerLink {
  readOnly: string | null;
  waiting: boolean;
}

export const Composer = memo(function Composer({
  value,
  placeholder: placeholderProp,
  recipient,
  staging,
  workerPick = null,
  onWorkerPick,
  leadingChip = null,
  trailingAction = null,
  onSelectTarget,
  onManageProviders,
  stop: stopProp,
  onRewind,
  focusRev = 0,
  source,
  onChange,
  onSend,
  sending = false,
  mobileMove,
  disabled: disabledProp = false,
  link = null,
  autoFocus = false,
}: {
  value: string;
  placeholder: string;
  recipient?: string;
  staging: StagedFiles;
  workerPick?: WorkerPick | null;
  onWorkerPick?: (pick: WorkerPick | null) => void;
  leadingChip?: React.ReactNode;
  trailingAction?: React.ReactNode;
  onSelectTarget?: (targetKey: string, text: string) => void;
  onManageProviders?: () => void;
  disabled?: boolean;
  stop?: StopControl;
  onRewind?: (stopping: boolean) => boolean;
  focusRev?: number;
  link?: ComposerLink | null;
  source?: ComposerSource;
  onChange: (value: string) => void;
  mobileMove?: { pmBusy: boolean; openCount: number; move: () => void };
  onSend: (text: string, files: File[]) => void | Promise<void>;
  sending?: boolean;
  autoFocus?: boolean;
}) {
  const readOnly = link?.readOnly ?? null;
  const disabled = disabledProp || readOnly !== null;
  const placeholder = readOnly ?? placeholderProp;
  const stop = readOnly === null ? stopProp : undefined;
  const ref = useRef<HTMLTextAreaElement>(null);
  useComposerTabFocus(ref);
  const mirrorRef = useRef<HTMLDivElement>(null);
  const { files, busy, notice } = staging;
  useNoticeAutoHide(staging);
  useEffect(() => { staging.ensurePreviews?.(); }, [staging]);
  const tooLong = value.length * 3 > MAX_MESSAGE_BYTES && byteLength(value) > MAX_MESSAGE_BYTES;
  const hasContent = value.trim() !== "" || files.length > 0;
  const canSend = !disabled && !link?.waiting && hasContent && !tooLong && !busy && !sending;
  const showStop = stop !== undefined && stop.busy && !hasContent;
  const blockingMessage = tooLong ? "Message too long" : showStop && stop.failed ? "Couldn't stop" : null;
  const status: ComposerNotice | null = blockingMessage ? { kind: "failed", message: blockingMessage } : notice;
  const uploading = busy && files.length > 0 && !status;
  const mobile = useMobileShell();
  const [bounce, setBounce] = useState(false);
  const hadContent = useRef(hasContent);
  useEffect(() => {
    if (hasContent && !hadContent.current) setBounce(true);
    else if (!hasContent) setBounce(false);
    hadContent.current = hasContent;
  }, [hasContent]);
  const [composing, setComposing] = useState<{ value: string; multiline: boolean; height: number | null } | null>(null);
  const sizingValue = (composing?.value ?? value).slice(0, MAX_MESSAGE_BYTES);
  const hasNewline = sizingValue.includes("\n");
  const hasLeadingChip = leadingChip !== null && leadingChip !== undefined && leadingChip !== false;
  const hasChips = files.length > 0 || workerPick !== null || hasLeadingChip;
  const softWrapped = useComposerSoftWrap(ref, hasChips || hasNewline || composing !== null ? "" : sizingValue);
  const multiline = composing?.multiline ?? (hasChips || hasNewline || softWrapped);
  const nativeSizing = multiline && NATIVE_MULTILINE_SIZING;
  const [cursor, setCursor] = useState(0);
  const pendingCursor = useRef<number | null>(null);
  const repickCaret = useRef<number | null>(null);
  const menuId = useId();
  const suggest = useComposerSuggest({
    source,
    value,
    cursor,
    enabled: !disabled && !busy,
    onReplace: (text, at) => {
      pendingCursor.current = at;
      setCursor(at);
      onChange(text);
    },
    onPick:
      onWorkerPick &&
      ((pick, rest) => {
        const at = Math.min(repickCaret.current ?? 0, rest.length);
        repickCaret.current = null;
        onWorkerPick(pick);
        pendingCursor.current = at;
        setCursor(at);
        onChange(rest);
      }),
    onSelectTarget:
      onSelectTarget &&
      ((targetKey, rest, at) => {
        onSelectTarget(targetKey, rest);
        pendingCursor.current = at;
        setCursor(at);
        onChange(rest);
      }),
    onManageProviders,
  });

  const repick = () => {
    const el = ref.current;
    const head = `/${WORKER_COMMAND} `;
    const cmdPrefix = `/${WORKER_COMMAND}`;
    if (value === cmdPrefix || value.startsWith(head) || value.startsWith(`${cmdPrefix}\n`)) {
      const nl = value.indexOf("\n");
      const rest = nl < 0 ? "" : value.slice(nl + 1);
      onChange(rest === "" ? head : `${head}\n${rest}`);
    } else {
      repickCaret.current = el?.selectionStart ?? value.length;
      onChange(value === "" ? head : `${head}\n${value}`);
    }
    suggest.reopen();
    pendingCursor.current = head.length;
    setCursor(head.length);
    el?.focus({ preventScroll: true });
  };

  const focusOnMount = useEffectEvent(() => {
    const input = ref.current;
    if (!autoFocus || disabled || !input || !pointerMatches(POINTER_FINE, true)) return;
    // A device disappearing can remount the background composer while a dialog still owns the keyboard.
    const dialog = document.querySelector(OPEN_OVERLAY_SELECTOR);
    if (!dialog || dialog.contains(input)) input.focus({ preventScroll: true });
  });
  useEffect(() => { focusOnMount(); }, []);
  useComposerGlobalEscape({
    disabled,
    composing: composing !== null,
    ownTextarea: ref,
    menuOpen: suggest.menu !== null,
    dismissMenu: suggest.dismiss,
    stop,
    onRewind,
  });
  const commandEnd = !disabled && composing === null ? leadingCommandEnd(value, suggest.commands) : null;
  const mirrorActive = commandEnd !== null;
  const prevFocusRev = useRef(focusRev);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const focusChanged = focusRev !== prevFocusRev.current;
    if (focusChanged) {
      prevFocusRev.current = focusRev;
      if (!disabled) {
        el.focus({ preventScroll: true });
        const end = el.value.length;
        el.setSelectionRange(end, end);
        el.scrollTop = el.scrollHeight;
        pendingCursor.current = null;
        setCursor(end);
      }
    } else if (pendingCursor.current !== null) {
      el.setSelectionRange(pendingCursor.current, pendingCursor.current);
      pendingCursor.current = null;
    }
    if (mirrorRef.current) mirrorRef.current.scrollTop = el.scrollTop;
  }, [value, focusRev, disabled, mirrorActive]);
  const changeInput = (el: HTMLTextAreaElement) => {
    if (!el.value.startsWith(`/${WORKER_COMMAND}`)) repickCaret.current = null;
    setCursor(el.selectionStart);
    onChange(el.value);
    if (notice !== null) staging.dismissNotice();
  };
  const finishComposition = (el: HTMLTextAreaElement) => {
    if (composing === null) return;
    if (el.value !== value) changeInput(el);
    setComposing(null);
  };
  const submit = () => {
    if (!canSend) return;
    staging.track(
      onSend(
        value.trim(),
        files.map((f) => f.file),
      ),
    );
  };

  const menu = suggest.menu;
  const picking = menu !== null && menu.items.length > 0;
  return (
    <>
      {menu && <ComposerMenu id={menuId} menu={menu} onSelect={suggest.select} onHighlight={suggest.highlight} />}
      <div data-multiline={multiline} className={FRAME_CLASS}>
        {hasChips && (
          <ComposerChips
            leadingChip={leadingChip}
            workerPick={onWorkerPick ? workerPick : null}
            files={files}
            disabled={disabled}
            busy={busy}
            onEditPick={repick}
            onRemovePick={() => {
              repickCaret.current = null;
              onWorkerPick?.(null);
            }}
            onRemoveFile={staging.remove}
          />
        )}
        <div className={ROW_CLASS}>
          {multiline && !nativeSizing && (
            <div aria-hidden="true" className={`${MIRROR_CLASS} ${TEXT_CELL}`} style={TEXT_LIMIT}>
              {sizingValue}{"\u200b"}
            </div>
          )}
          {commandEnd !== null && <ComposerCommandMirror mirrorRef={mirrorRef} value={value} commandEnd={commandEnd} className={COMMAND_MIRROR_CLASS} />}
          <textarea
            ref={ref}
            rows={1}
            aria-label="Message"
            aria-describedby={recipient && !disabled ? `${menuId}-recipient` : undefined}
            placeholder={placeholder}
            readOnly={busy}
            disabled={disabled}
            spellCheck={false}
            autoCorrect="off"
            autoCapitalize="off"
            className={cn(
              TEXTAREA_CLASS,
              TEXT_CELL,
              !multiline ? cn("relative", SINGLE_ROW_HEIGHT_CLASS) : nativeSizing ? "relative" : "absolute inset-0 h-full",
              mirrorActive && "text-transparent",
            )}
            style={nativeSizing ? { ...TEXT_LIMIT, fieldSizing: "content", height: composing?.height ?? undefined } : undefined}
            value={value}
            aria-autocomplete={source ? "list" : undefined}
            aria-controls={picking ? menuId : undefined}
            aria-activedescendant={picking && menu.activeIndex >= 0 ? optionId(menuId, menu.activeIndex) : undefined}
            onChange={(e) => changeInput(e.currentTarget)}
            onScroll={(e) => {
              if (mirrorRef.current) mirrorRef.current.scrollTop = e.currentTarget.scrollTop;
            }}
            onCompositionStart={(e) => setComposing({
              value: e.currentTarget.value,
              multiline,
              height: nativeSizing ? e.currentTarget.getBoundingClientRect().height : null,
            })}
            onCompositionEnd={(e) => finishComposition(e.currentTarget)}
            onBlur={(e) => finishComposition(e.currentTarget)}
            onSelect={(e) => setCursor(e.currentTarget.selectionStart)}
            onPaste={(e) => {
              if (e.clipboardData.files.length === 0) return;
              e.preventDefault();
              readDropped(e.clipboardData, staging.add);
            }}
            onKeyDown={(e) => {
              // Enter may confirm an IME candidate even when WebKit reports isComposing as false.
              if (composing !== null || e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (suggest.handleKey(e)) {
                e.preventDefault();
                return;
              }
              if (e.key !== "Enter" || e.shiftKey) return;
              if (pointerMatches(POINTER_COARSE, false)) return;
              e.preventDefault();
              submit();
            }}
          />
          {(!uploading || mobile) && <ComposerAttachButton disabled={busy || disabled} owner={staging.owner} onFiles={staging.add} />}
          {uploading && (
            <span role="status" className={cn("flex items-center text-minor text-muted-foreground", mobile ? STATUS_CLASS : "composer-upload col-start-1 row-start-2 pl-3")}>
              <StatusShimmer text="Uploading…" />
            </span>
          )}
          {recipient && !disabled && (
            <span id={`${menuId}-recipient`} title={recipient} className="composer-recipient type-meta col-start-2 row-start-2 hidden min-w-0 truncate px-2 text-muted-foreground">{recipient}</span>
          )}
          {status && <ComposerStatus notice={status} hasFiles={files.length > 0} onDismiss={blockingMessage ? undefined : staging.dismissNotice} />}
          <ComposerActions
            trailingAction={trailingAction}
            mobileMove={mobileMove}
            hasContent={hasContent}
            disabled={disabled}
            canSend={canSend}
            picking={picking}
            showStop={showStop}
            stop={stop}
            bounce={bounce}
            onSubmit={submit}
          />
        </div>
      </div>
    </>
  );
});

export const DraftComposer = memo(function DraftComposer({
  draft,
  ...rest
}: Omit<ComponentProps<typeof Composer>, "value" | "onChange" | "focusRev"> & { draft: DraftSlot }) {
  const value = useStore(draft.store);
  const workerPick = useStore(draft.pick);
  const focusRev = useStore(draft.focusRev);
  return <Composer value={value} onChange={draft.set} workerPick={workerPick} onWorkerPick={draft.setPick} focusRev={focusRev} {...rest} />;
});

type TargetBoxEdge = { question?: ReactNode; notice?: undefined } | { question?: undefined; notice?: ReactNode };

/** Target look: the one box that everything is written in. A question or a notice sits on its top edge, one at a time. */
export function TargetMessageBox({ question, notice, attachments, editor, actions }: TargetBoxEdge & {
  /** File cards and pictures on their way in, above the text. */
  attachments?: ReactNode;
  /** The text field. */
  editor: ReactNode;
  /** Add files at the start, then the model and Send at the end. */
  actions: ReactNode;
}) {
  return (
    <div className="t-box">
      {question ?? notice}
      <div className="t-box-body" data-files={attachments ? "" : undefined}>
        {attachments && <div className="t-box-files">{attachments}</div>}
        {editor}
        <div className="t-box-actions">{actions}</div>
      </div>
    </div>
  );
}

/** Target look: gray with nothing to send, blue with something, and an ink square that stops the work. It keeps the focus when it changes. */
export function TargetSendButton({ mode = "send", name = "Send", disabled = false, busy = false, onClick, ...press }: ButtonEvents & {
  mode?: "send" | "stop";
  /** What sending does here, when the words go somewhere else than into the conversation. */
  name?: string;
  /** Nothing to send. */
  disabled?: boolean;
  busy?: boolean;
}) {
  const still = disabled || busy;
  const label = busy ? (mode === "stop" ? "Stopping" : "Sending") : mode === "stop" ? "Stop" : name;
  return (
    <button {...press} type="button" className="t-send" data-mode={mode} data-still={still || undefined} aria-label={label} title={label} aria-busy={busy || undefined} aria-disabled={still || undefined} onClick={(event) => { if (!still) onClick?.(event); }}>
      {busy ? <TargetLoader size="button" aria-hidden="true" /> : mode === "stop" ? <span className="t-send-stop" /> : <TargetArrowUp />}
    </button>
  );
}

/** Target look: the model and the effort in gray, which open the model picker. */
export function TargetModelButton({ children, ...props }: Omit<ComponentProps<"button">, "type" | "className">) {
  return <button {...props} type="button" className="t-select"><TruncatedText>{children}</TruncatedText><TargetChevronDown /></button>;
}
