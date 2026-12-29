import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent, ReactNode, RefObject } from "react";
import { useStore } from "zustand";
import { HUB_COMPOSER_COMMANDS, MAX_MESSAGE_BYTES } from "../../../../shared/index.ts";
import { TargetMessageBox, TargetSendButton } from "../../../components/Composer.tsx";
import { useComposerSoftWrap } from "../../../composer-layout.ts";
import { conversationSource, useComposerSuggest } from "../../../composer-suggest.ts";
import type { ComposerSource, MenuItem, MenuKind } from "../../../composer-suggest.ts";
import { detectComposerTrigger, WORKER_COMMAND } from "../../../composer-trigger.ts";
import { useClient } from "../../../device-scope.tsx";
import { ENDED_TARGET } from "../../../draft-owners.ts";
import { SCROLL_ROUNDING_PX } from "../../../limits.ts";
import { scrollRange } from "../../../scroll-ends.ts";
import type { PendingMessage } from "../../../state.ts";
import { TargetIconButton } from "../../../ui/button.tsx";
import { TargetTextarea } from "../../../ui/input.tsx";
import { CommandList, commandListProps } from "../../../ui/menu.tsx";
import type { CommandItem } from "../../../ui/menu.tsx";
import { FileText, Folder, Plus } from "../../../ui/target-icons.ts";
import { readDropped } from "../../../upload.ts";
import type { DraftSlot, IncomingFiles, StagedFiles } from "../../../upload.ts";
import { isComposingKey, isTouch, mayTakeFocus, useComposerEscape } from "../../../useComposerKeys.ts";
import type { ButtonEvents } from "../../../use-press-guard.ts";
import { useFileDrop } from "../../../useFileDrop.ts";
import type { StopControl } from "../../../useStop.ts";
import { useReturnOffer } from "../ReturnChat.tsx";
import { begin, giveBack, holdFor } from "./draft-use.ts";
import type { EdgeItem } from "./edge.ts";
import { EdgeCardView } from "./EdgeCardView.tsx";
import { EdgeStrip } from "./EdgeStrip.tsx";
import type { InputCommands, InputSource } from "./ChatInput.tsx";
import { InputAttachments } from "./InputAttachments.tsx";
import { ModelChoice } from "./ModelChoice.tsx";
import { aboutNow, isBlank, sendTo } from "./send-to.ts";
import { useEdge } from "./use-edge.ts";
import type { OwnFacts } from "./use-edge.ts";
import { useSend, useWritten } from "./use-send.ts";

const LIST_LABEL: Record<MenuKind, string> = { command: "Commands", file: "Files", target: "Projects", vendor: "Provider", model: "Model", effort: "Effort" };

/** Refused messages whose words went back into the box, which happens once for each. */
const returned = new WeakSet<PendingMessage>();

/** A file is named by its whole path. Rows that cannot be picked are left out, since a list shows only names. */
const rowsOf = (kind: MenuKind, items: readonly MenuItem[]): CommandItem[] =>
  items.flatMap((item, index) => {
    if (item.disabled) return [];
    const name = kind === "file" && item.detail !== "" ? `${item.detail}/${item.label}` : item.label;
    return [{ id: kind === "target" ? item.id : String(index), actionId: item.id, name, ...(kind === "file" ? { icon: item.id.endsWith("/") ? Folder : FileText } : {}) }];
  });

/** What Router's box has instead of a conversation. */
export interface RouterInput {
  readonly suggestions: ComposerSource;
  /** The project that the message goes straight to, or null when Router picks. */
  readonly target: string | null;
  readonly unavailable?: boolean;
  readonly onTarget: (key: string | null) => void;
  readonly onSendAgain: (clientId: string) => void;
  readonly model: ReactNode;
}

/** What the computer refused goes back into the box, where it can be changed. Sending the same again could never work. It waits while a reply from the box is on its way. */
function useRefusedWords(pending: readonly PendingMessage[], draft: DraftSlot, isReplying: boolean): void {
  useEffect(() => {
    if (isReplying) return;
    for (const item of pending) {
      if (item.failure !== "rejected" || returned.has(item)) continue;
      returned.add(item);
      if (item.text !== "" || item.workerPick) giveBack(draft, item.text, item.workerPick ?? null);
    }
  }, [pending, draft, isReplying]);
}

function showLastLine(text: HTMLTextAreaElement): number {
  const bottom = scrollRange(text);
  if (text.scrollTop < bottom) text.scrollTop = bottom;
  return bottom;
}

function useInputRows(field: RefObject<HTMLTextAreaElement | null>, value: string) {
  const isComposing = useRef(false);
  const [heldSingle, setHeldSingle] = useState<boolean | null>(null);
  const pinnedTop = useRef<number | null>(null);
  const onScroll = () => {
    const text = field.current!;
    // A scroll from the last resize can arrive after the next reflow during a drag.
    if (pinnedTop.current !== null && Math.abs(text.scrollTop - pinnedTop.current) <= SCROLL_ROUNDING_PX) return;
    pinnedTop.current = scrollRange(text) - text.scrollTop <= SCROLL_ROUNDING_PX ? text.scrollTop : null;
  };
  const followEnd = useCallback(() => {
    const text = field.current;
    if (!text || isComposing.current || text.selectionStart !== text.value.length) return;
    pinnedTop.current = showLastLine(text);
  }, [field]);
  const onResize = useCallback(() => {
    if (pinnedTop.current !== null) followEnd();
  }, [followEnd]);
  const hasBreak = value.includes("\n");
  const wraps = useComposerSoftWrap(field, hasBreak || heldSingle !== null ? "" : value.slice(0, MAX_MESSAGE_BYTES), onResize);
  const single = heldSingle ?? !(hasBreak || wraps);
  useLayoutEffect(() => {
    if (!single && heldSingle === null && document.activeElement === field.current) followEnd();
  }, [field, followEnd, heldSingle, single, value]);
  const composition = (active: boolean) => {
    isComposing.current = active;
    setHeldSingle(active ? single : null);
  };
  return { isComposing, single, composition, onScroll };
}

interface InputEditorProps {
  /** Without a view the conversation begins with the first message. */
  source: Omit<InputSource, "view" | "session" | "worker"> & { readonly view: InputSource["view"] | null; readonly draftPmId?: number };
  /** For messages that are already there, so a new conversation has none. */
  commands: InputCommands | null;
  router?: RouterInput;
  onSend: (text: string, files: File[]) => void;
  sendError?: string;
  outside?: EdgeItem | null;
  draft: DraftSlot;
  staging: StagedFiles;
  stop: StopControl;
  /** False while the computer reconnects or a Worker is being set up. Typing still works. */
  canWrite: boolean;
  showModel: boolean;
  dropZone: RefObject<HTMLElement | null> | undefined;
  /** Whether the box takes the focus when it appears. It notes here whether it had it when it went away. */
  hadFocus: RefObject<boolean>;
  onManageProviders?: (() => void) | undefined;
}

export function InputEditor({ source, commands, router, onSend, sendError, outside = null, draft, staging, stop, canWrite, showModel, dropZone, hadFocus, onManageProviders }: InputEditorProps) {
  const { view, pending, pm, personaRev, project, computer, waiting } = source;
  const id = view?.conversation.id ?? null;
  const value = useStore(draft.store);
  const pick = useStore(draft.pick);
  const focusRev = useStore(draft.focusRev);
  const { files, busy, notice } = staging;
  // Comes last: it takes the edge only while nothing failed and nothing waits for the reader.
  const returnOffer = useReturnOffer();
  const client = useClient();
  const box = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const { isComposing, single, composition, onScroll } = useInputRows(field, value);
  const caret = useRef<number | null>(null);
  const caretBeforePick = useRef<number | null>(null);
  const isAllSelected = useRef(false);
  const [cursor, setCursor] = useState(router?.target ? 0 : value.length);
  useEffect(() => staging.ensurePreviews?.(), [staging]);

  const { written, holdsFiles, isReading, isReplying, turn } = useWritten(draft, staging);
  // The words that are on their way stay as they are until they have arrived.
  const isLocked = busy || isReplying;
  const hasWords = !isBlank(value);
  const hasContent = hasWords || files.length > 0;
  // A folder that is still being read would be left behind.
  const needsChoice = router?.unavailable;
  const isReady = canWrite && hasContent && !isLocked && !isReading && !needsChoice;

  /** Words and files belong to the question that is there when they are begun, and to nothing that comes later. */
  const put = (text: string, isBegun = !hasWords && !holdsFiles) => {
    if (isBegun) begin(draft, aboutNow(edge.question));
    draft.set(text);
  };
  const add = (incoming: IncomingFiles) => { put(value); holdFor(draft, incoming); staging.add(incoming); };
  const write = (text: string, at: number) => {
    caret.current = at;
    setCursor(at);
    put(text);
  };
  const isPm = view?.conversation.kind === "pm";
  const ofConversation = useMemo(() => (id === null ? undefined : conversationSource(id, client.url, isPm ? HUB_COMPOSER_COMMANDS : undefined)), [id, client, isPm]);
  const suggest = useComposerSuggest({
    onMissingTarget: router && ((start) => draft.setTarget(ENDED_TARGET, start)),
    source: router?.suggestions ?? ofConversation, guardFileSelection: !router && id !== null,
    value,
    cursor,
    enabled: !isLocked,
    onReplace: write,
    onPick: (next, rest) => {
      draft.setPick(next);
      write(rest, Math.min(caretBeforePick.current ?? 0, rest.length));
      caretBeforePick.current = null;
    },
    onSelectTarget: router && ((key, text, at) => {
      if (needsChoice) staging.dismissNotice();
      router.onTarget(key);
      // Close suggestions over literal mentions without queuing a caret move for the next keystroke.
      if (text === value) setCursor(at);
      else write(text, at);
    }),
    onManageProviders,
  });
  const listId = useId();
  const { menu, waitingForFiles } = suggest;
  const rows = menu ? rowsOf(menu.kind, menu.items) : [];
  const active = menu?.kind === "target" ? menu.items[menu.activeIndex]?.id ?? null : rows.find((row) => row.id === String(menu?.activeIndex))?.id ?? null;
  const indexOf = (row: string) => menu?.kind === "target" ? menu.items.findIndex((item) => item.id === row) : Number(row);
  // A half-typed command is not a message, while a file name in one is.
  const isPicking = menu !== null && menu.kind !== "file" && rows.length > 0;

  const pickAgain = () => {
    const head = `/${WORKER_COMMAND} `;
    const isOpen = value === head.trimEnd() || value.startsWith(head) || value.startsWith(`${head.trimEnd()}\n`);
    const end = value.indexOf("\n");
    const rest = !isOpen ? value : end < 0 ? "" : value.slice(end + 1);
    if (!isOpen) caretBeforePick.current = field.current?.selectionStart ?? value.length;
    write(rest === "" ? head : `${head}\n${rest}`, head.length);
    suggest.reopen();
    field.current?.focus({ preventScroll: true });
  };

  const targetAgain = () => {
    suggest.openTargets(draft.getTargetStart());
    field.current?.focus({ preventScroll: true });
  };

  useLayoutEffect(() => {
    const text = field.current!;
    if (hadFocus.current && mayTakeFocus(text)) text.focus({ preventScroll: true });
    return () => {
      hadFocus.current = document.activeElement === text;
    };
  }, [hadFocus]);
  const focusSeen = useRef(focusRev);
  useLayoutEffect(() => {
    const text = field.current;
    if (!text) return;
    if (focusRev !== focusSeen.current) {
      focusSeen.current = focusRev;
      caret.current = null;
      if (mayTakeFocus(text)) text.focus({ preventScroll: true });
      text.setSelectionRange(text.value.length, text.value.length);
      showLastLine(text);
      setCursor(text.value.length);
    } else if (caret.current !== null) {
      text.setSelectionRange(caret.current, caret.current);
      caret.current = null;
    }
  }, [value, focusRev]);

  useComposerEscape(field, () => {
    if (isComposing.current) return false;
    if (menu || waitingForFiles) {
      suggest.dismiss();
      return true;
    }
    if (!canWrite) return false;
    if (stop.canStop) {
      stop.onStop();
      return true;
    }
    const taken = id === null || !commands || isReplying ? null : commands.rewind(id, stop.stopping, draft.get());
    if (taken) giveBack(draft, taken.text, taken.workerPick);
    return taken !== null;
  });

  useRefusedWords(pending, draft, isReplying);

  const [retrying, setRetrying] = useState<ReadonlySet<string>>(new Set());
  const last = view?.messages.findLast((message) => message.sender === "user");
  const isUndelivered = last?.status === "failed" && last.meta?.["deliveryConfirmed"] !== true;
  const facts: OwnFacts = {
    computer, staging: needsChoice && notice?.kind === "failed" ? { ...staging, notice: null } : staging, pending, retrying, stop,
    outside: needsChoice ? {
      id: "lost-project", isOwn: true, dismiss: null,
      text: draft.getTargetStart() !== undefined ? "Project unavailable. Choose again." : "The selected project isn't available right now. Check your text and choose again.",
    } : sendError && hasContent ? {
      id: `first:${staging.owner}`, text: `Not sent. ${sendError}`, isOwn: true,
      ...(isReady && sendTo(null, written).tooLong === null ? { action: { label: "Try again", run: () => submit() } } : {}),
    } : outside,
    undelivered: isUndelivered && commands ? { key: String(last.id), reason: last.failureReason, retry: () => commands.actions.onRetryMessage(last.id), busy: commands.actions.retry[last.id] === "retrying" } : null,
    onSendAgain: ({ clientId }) => {
      const again = router?.onSendAgain ?? commands?.retrySend;
      if (!canWrite || !again) return;
      setRetrying((now) => new Set([...now].filter((one) => pending.some((item) => item.clientId === one)).concat(clientId)));
      again(clientId);
    },
    onChooseAgain: (item) => {
      if (isReplying) return;
      if (!returned.has(item)) giveBack(draft, item.text, item.workerPick ?? null);
      returned.add(item);
      picker.current?.click();
    },
    onUploadAgain: () => submit(),
  };
  const edge = useEdge(facts, { waiting, latest: view?.messages.at(-1), written, turn });
  const { to, canSend, submit, isSettled, guard } = useSend({ question: edge.question, written, draft, staging, isReady, onMessage: (text) => onSend(text, files.map(({ file }) => file)) });
  const { shown } = edge;
  const edgeHadFocus = useRef(false);
  // The card that had the focus is gone. One that was opened elsewhere has given it back there by now, if it could.
  useEffect(() => {
    if (edgeHadFocus.current && document.activeElement === document.body && mayTakeFocus(field.current!)) field.current!.focus({ preventScroll: true });
    edgeHadFocus.current = false;
  });

  const isDropping = useFileDrop(dropZone ?? box, !canWrite || isLocked ? null : add);
  const showsStop = stop.busy && !hasContent;
  const press: ButtonEvents = showsStop ? { onClick: stop.onStop } : guard("send", submit);
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (isComposing.current || isComposingKey({ isComposing: event.nativeEvent.isComposing, keyCode: event.keyCode })) return;
    if ((rows.length > 0 || menu?.kind === "target" || waitingForFiles || event.key === "Escape") && suggest.handleKey(event)) return event.preventDefault();
    if (event.key !== "Enter" || event.shiftKey) return;
    if (needsChoice && detectComposerTrigger(value, cursor)?.kind === "file") return event.preventDefault();
    if (isTouch()) return;
    event.preventDefault();
    if (!event.repeat && isSettled(event)) submit();
  };
  const isNew = isPm && view.messages.length === 0 && !view.hasMore && pending.length === 0;
  const placeholder = router ? "Tell Router" : isPm ? (isNew ? `What should ${project} work on first?` : `Message ${project}`) : !view || view.workerKind === "side_chat" ? "Ask on the side" : "Message";
  const target = router?.target ?? null;
  const attachments = files.length > 0 || pick || target !== null ? (
    <InputAttachments
      target={target === null ? null : { name: target, onAgain: targetAgain, onRemove: () => router?.onTarget(null) }}
      pick={pick && { value: pick, onAgain: pickAgain, onRemove: () => draft.setPick(null) }}
      staging={staging}
      owner={{ pmId: view ? view.conversation.pmId : source.draftPmId, conversationId: view?.conversation.id }}
    />
  ) : undefined;
  return (
    <div ref={box} className="nc-input">
      {(menu || waitingForFiles) && (
        <div className="nc-suggest">
          <CommandList id={listId} label={LIST_LABEL[menu?.kind ?? "file"]} items={rows} active={active}
            fileState={waitingForFiles ? "waiting" : menu?.kind === "file" ? "ready" : undefined}
            onActive={(row) => suggest.highlight(indexOf(row))}
            onPick={(row) => {
              const item = menu?.items[indexOf(row)];
              if (item) suggest.select(item);
            }} />
        </div>
      )}
      <TargetMessageBox
        dropping={isDropping}
        addFiles={<TargetIconButton size="large" aria-label="Add files" disabled={busy} onClick={() => { put(value); picker.current?.click(); }}><Plus /></TargetIconButton>}
        notice={shown?.card ? (
          <EdgeCardView
            key={`${shown.id}:${edge.focused}`}
            card={shown.card}
            computer={computer}
            canWrite={canWrite}
            pages={edge.pages}
            isOver={edge.isOver}
            isOneOfMany={edge.isOneOfMany}
            takeFocus={edge.focused !== null}
            hasMessage={waiting?.hasMessages ?? false}
            hadFocus={edgeHadFocus}
            onFold={edge.fold}
            onReplyAgain={canSend && to.card?.key === shown.card.key ? submit : undefined}
            onGone={edge.leave}
          />
        ) : shown ? <EdgeStrip item={shown} onFold={edge.fold} /> : returnOffer}
        attachments={attachments}
        editor={
          <TargetTextarea
            ref={field}
            rows={1}
            singleLine={single}
            aria-label="Message"
            placeholder={to.placeholder ?? placeholder}
            readOnly={isLocked}
            spellCheck={false}
            autoCorrect="off"
            autoCapitalize="off"
            value={value}
            {...(menu ? commandListProps(listId, active) : {})}
            onChange={(event) => {
              const text = event.currentTarget;
              if (!text.value.startsWith(`/${WORKER_COMMAND}`)) caretBeforePick.current = null;
              setCursor(text.selectionStart);
              put(text.value, !holdsFiles && (!hasWords || isAllSelected.current));
              isAllSelected.current = false;
              // A failed upload is still there after a word is changed.
              if (notice && (notice.kind === "skipped" || files.length === 0)) staging.dismissNotice();
            }}
            onSelect={(event) => {
              const { selectionStart, selectionEnd, value: all } = event.currentTarget;
              setCursor(selectionStart);
              isAllSelected.current = all !== "" && selectionStart === 0 && selectionEnd === all.length;
            }}
            onCompositionStart={() => composition(true)}
            onCompositionEnd={() => composition(false)}
            onScroll={onScroll}
            onBlur={() => composition(false)}
            onPaste={(event) => {
              if (event.clipboardData.files.length === 0) return;
              event.preventDefault();
              if (!busy) readDropped(event.clipboardData, add);
            }}
            onKeyDown={onKeyDown}
          />
        }
        actions={
          <>
            {router?.model}
            {showModel && pm && <ModelChoice pm={pm} rev={personaRev} disabled={!canWrite} onManageProviders={onManageProviders} />}
            <TargetSendButton
              mode={showsStop ? "stop" : "send"}
              name={to.label}
              busy={showsStop ? stop.stopping : isReplying || (busy && files.length === 0)}
              disabled={showsStop ? !canWrite : !canSend || isPicking}
              onPointerDown={press.onPointerDown}
              onPointerUp={press.onPointerUp}
              onPointerCancel={press.onPointerCancel}
              onKeyDown={press.onKeyDown}
              onKeyUp={press.onKeyUp}
              onBlur={press.onBlur}
              onClick={press.onClick}
            />
          </>
        }
      />
      {/* A file window answers the input it was opened from, so the next owner needs one of its own. */}
      <input
        key={staging.owner}
        ref={picker}
        type="file"
        multiple
        hidden
        aria-label="Choose files"
        onChange={(event) => {
          staging.add(Array.from(event.target.files ?? []));
          event.target.value = "";
        }}
      />
    </div>
  );
}
