import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent, ReactNode, RefObject } from "react";
import { useStore } from "zustand";
import { HUB_COMPOSER_COMMANDS, MAX_MESSAGE_BYTES } from "../../../../shared/index.ts";
import { TargetMessageBox, TargetSendButton } from "../../../components/Composer.tsx";
import { conversationSource, useComposerSuggest } from "../../../composer-suggest.ts";
import type { ComposerSource, MenuItem, MenuKind } from "../../../composer-suggest.ts";
import { WORKER_COMMAND } from "../../../composer-trigger.ts";
import { useClient } from "../../../device-scope.tsx";
import { byteLength } from "../../../format.ts";
import { useModelCatalogs } from "../../../models.tsx";
import type { PendingMessage } from "../../../state.ts";
import { TargetIconButton } from "../../../ui/button.tsx";
import { Chip } from "../../../ui/chip.tsx";
import { EndBar } from "../../../ui/empty.tsx";
import { TargetTextarea } from "../../../ui/input.tsx";
import { CommandList, commandListProps } from "../../../ui/menu.tsx";
import type { CommandItem } from "../../../ui/menu.tsx";
import { FileText, Folder, Plus, X } from "../../../ui/target-icons.ts";
import { readDropped } from "../../../upload.ts";
import type { DraftSlot, StagedFiles } from "../../../upload.ts";
import { isComposingKey, isTouch, mayTakeFocus, useComposerEscape } from "../../../useComposerKeys.ts";
import { useFileDrop } from "../../../useFileDrop.ts";
import type { StopControl } from "../../../useStop.ts";
import { workerPickLabels } from "../../../worker-pick.ts";
import { useReturnOffer } from "../ReturnChat.tsx";
import type { EdgeItem } from "./edge.ts";
import { EdgeCardView } from "./EdgeCardView.tsx";
import { EdgeStrip } from "./EdgeStrip.tsx";
import type { InputCommands, InputSource } from "./ChatInput.tsx";
import { ModelChoice } from "./ModelChoice.tsx";
import { StagedItem } from "./StagedFiles.tsx";
import { useEdge } from "./use-edge.ts";
import type { OwnFacts } from "./use-edge.ts";

const LIST_LABEL: Record<MenuKind, string> = { command: "Commands", file: "Files", target: "Projects", vendor: "Provider", model: "Model", effort: "Effort" };

/** Refused messages whose words went back into the box, which happens once for each. */
const returned = new WeakSet<PendingMessage>();

/** A file is named by its whole path. Rows that cannot be picked are left out, since a list shows only names. */
const rowsOf = (kind: MenuKind, items: readonly MenuItem[]): CommandItem[] =>
  items.flatMap((item, index) => {
    if (item.disabled) return [];
    const isTwin = kind === "target" && item.detail !== "" && items.some((other) => other !== item && other.label === item.label);
    const name = kind === "file" && item.detail !== "" ? `${item.detail}/${item.label}` : isTwin ? `${item.label} (${item.detail})` : item.label;
    return [{ id: String(index), name, ...(kind === "file" ? { icon: item.id.endsWith("/") ? Folder : FileText } : {}) }];
  });

/** What Router's box has instead of a conversation. */
export interface RouterInput {
  readonly suggestions: ComposerSource;
  /** The project that the message goes straight to, or null when Router picks. */
  readonly target: string | null;
  readonly onTarget: (key: string | null) => void;
  readonly onSendAgain: (clientId: string) => void;
  readonly model: ReactNode;
}

/** What the computer refused goes back into the box, where it can be changed. Sending the same again could never work. */
function useRefusedWords(pending: readonly PendingMessage[], draft: DraftSlot): void {
  useEffect(() => {
    for (const item of pending) {
      if (item.failure !== "rejected" || returned.has(item)) continue;
      returned.add(item);
      if (item.text !== "" || item.workerPick) draft.restore(item.text, item.workerPick ?? null);
    }
  }, [pending, draft]);
}

export function InputEditor({ source, commands, router, onSend, sendError, outside = null, draft, staging, stop, canWrite, showModel, dropZone, hadFocus, onManageProviders }: {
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
}) {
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
  const isComposing = useRef(false);
  const caret = useRef<number | null>(null);
  const caretBeforePick = useRef<number | null>(null);
  const [cursor, setCursor] = useState(value.length);
  useEffect(() => staging.ensurePreviews?.(), [staging]);

  const isTooLong = value.length * 3 > MAX_MESSAGE_BYTES && byteLength(value) > MAX_MESSAGE_BYTES;
  const hasContent = value.trim() !== "" || files.length > 0;
  const canSend = canWrite && hasContent && !isTooLong && !busy;
  const submit = () => {
    if (canSend) onSend(value.trim(), files.map(({ file }) => file));
  };

  const write = (text: string, at: number) => {
    caret.current = at;
    setCursor(at);
    draft.set(text);
  };
  const isPm = view?.conversation.kind === "pm";
  const ofConversation = useMemo(() => (id === null ? undefined : conversationSource(id, client.url, isPm ? HUB_COMPOSER_COMMANDS : undefined)), [id, client, isPm]);
  const suggest = useComposerSuggest({
    source: router?.suggestions ?? ofConversation,
    value,
    cursor,
    enabled: !busy,
    onReplace: write,
    onPick: (next, rest) => {
      draft.setPick(next);
      write(rest, Math.min(caretBeforePick.current ?? 0, rest.length));
      caretBeforePick.current = null;
    },
    onSelectTarget: router && ((key, text, at) => {
      router.onTarget(key);
      write(text, at);
    }),
    onManageProviders,
  });
  const listId = useId();
  const { menu } = suggest;
  const rows = menu ? rowsOf(menu.kind, menu.items) : [];
  const active = rows.find((row) => row.id === String(menu?.activeIndex))?.id ?? null;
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
    write(value === "" ? "@" : `@ ${value}`, 1);
    suggest.reopen();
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
      text.scrollTop = text.scrollHeight;
      setCursor(text.value.length);
    } else if (caret.current !== null) {
      text.setSelectionRange(caret.current, caret.current);
      caret.current = null;
    }
  }, [value, focusRev]);

  useComposerEscape(field, () => {
    if (isComposing.current) return false;
    if (menu) {
      suggest.dismiss();
      return true;
    }
    if (!canWrite) return false;
    if (stop.canStop) {
      stop.onStop();
      return true;
    }
    const taken = id === null || !commands ? null : commands.rewind(id, stop.stopping, draft.get());
    if (taken) draft.restore(taken.text, taken.workerPick);
    return taken !== null;
  });

  useRefusedWords(pending, draft);

  const [retrying, setRetrying] = useState<ReadonlySet<string>>(new Set());
  const last = view?.messages.findLast((message) => message.sender === "user");
  const isUndelivered = last?.status === "failed" && last.meta?.["deliveryConfirmed"] !== true;
  const facts: OwnFacts = {
    computer, staging, pending, retrying, stop, isTooLong,
    outside: sendError && hasContent ? {
      id: `first:${staging.owner}`, text: `Not sent. ${sendError}`, isOwn: true,
      ...(canSend ? { action: { label: "Try again", run: submit } } : {}),
    } : outside,
    undelivered: isUndelivered && commands ? { key: String(last.id), reason: last.failureReason, retry: () => commands.actions.onRetryMessage(last.id), busy: commands.actions.retry[last.id] === "retrying" } : null,
    onSendAgain: ({ clientId }) => {
      const again = router?.onSendAgain ?? commands?.retrySend;
      if (!canWrite || !again) return;
      setRetrying((now) => new Set([...now].filter((one) => pending.some((item) => item.clientId === one)).concat(clientId)));
      again(clientId);
    },
    onChooseAgain: (item) => {
      if (!returned.has(item)) draft.restore(item.text, item.workerPick ?? null);
      returned.add(item);
      picker.current?.click();
    },
    onUploadAgain: submit,
  };
  const edge = useEdge(facts, waiting);
  const { shown } = edge;
  const edgeHadFocus = useRef(false);
  // The card that had the focus is gone. One that was opened elsewhere has given it back there by now, if it could.
  useEffect(() => {
    if (edgeHadFocus.current && document.activeElement === document.body && mayTakeFocus(field.current!)) field.current!.focus({ preventScroll: true });
    edgeHadFocus.current = false;
  });

  const isDropping = useFileDrop(dropZone ?? box, busy ? null : staging.add);
  const catalogs = useModelCatalogs(false);
  const showsStop = stop.busy && !hasContent;
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (isComposing.current || isComposingKey({ isComposing: event.nativeEvent.isComposing, keyCode: event.keyCode })) return;
    if ((rows.length > 0 || event.key === "Escape") && suggest.handleKey(event)) return event.preventDefault();
    if (event.key !== "Enter" || event.shiftKey || isTouch()) return;
    event.preventDefault();
    if (!event.repeat) submit();
  };
  const isNew = isPm && view.messages.length === 0 && !view.hasMore && pending.length === 0;
  const placeholder = router ? "Tell Router" : isPm ? (isNew ? `What should ${project} work on first?` : `Message ${project}`) : !view || view.workerKind === "side_chat" ? "Ask on the side" : "Message";
  const target = router?.target ?? null;
  const attachments = files.length > 0 || pick || target !== null ? (
    <>
      {target !== null && (
        <div className="flex max-w-full min-w-0 items-center gap-1">
          <Chip disabled={busy} onClick={targetAgain}>{`To ${target}`}</Chip>
          <TargetIconButton size="tiny" quiet aria-label="Let Router pick the project" disabled={busy} onClick={() => router?.onTarget(null)}><X /></TargetIconButton>
        </div>
      )}
      {pick && (
        <div className="flex max-w-full min-w-0 items-center gap-1">
          <Chip disabled={busy} onClick={pickAgain}>{`Workers: ${workerPickLabels(pick, catalogs).join(" ")}`}</Chip>
          <TargetIconButton size="tiny" quiet aria-label="Remove the Worker model" disabled={busy} onClick={() => draft.setPick(null)}><X /></TargetIconButton>
        </div>
      )}
      {files.length > 0 && (
        <ul aria-label="Files to send" className="contents">
          {files.map((item) => (
            <StagedItem
              key={item.key}
              item={item}
              owner={{ pmId: view ? view.conversation.pmId : source.draftPmId, conversationId: view?.conversation.id }}
              busy={busy}
              onRemove={() => staging.remove(item.key)}
            />
          ))}
        </ul>
      )}
    </>
  ) : undefined;
  return (
    <div ref={box} className="nc-input">
      {menu && (
        <div className="nc-suggest">
          <CommandList id={listId} label={LIST_LABEL[menu.kind]} items={rows} active={active} onActive={(row) => suggest.highlight(Number(row))} onPick={(row) => suggest.select(menu.items[Number(row)]!)} />
        </div>
      )}
      <TargetMessageBox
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
            onGone={edge.leave}
          />
        ) : shown ? <EdgeStrip item={shown} onFold={edge.fold} /> : returnOffer}
        attachments={attachments}
        editor={
          <TargetTextarea
            ref={field}
            rows={1}
            aria-label="Message"
            placeholder={placeholder}
            readOnly={busy}
            spellCheck={false}
            autoCorrect="off"
            autoCapitalize="off"
            value={value}
            {...(menu ? commandListProps(listId, active) : {})}
            onChange={(event) => {
              const text = event.currentTarget;
              if (!text.value.startsWith(`/${WORKER_COMMAND}`)) caretBeforePick.current = null;
              setCursor(text.selectionStart);
              draft.set(text.value);
              // A failed upload is still there after a word is changed.
              if (notice && (notice.kind === "skipped" || files.length === 0)) staging.dismissNotice();
            }}
            onSelect={(event) => setCursor(event.currentTarget.selectionStart)}
            onCompositionStart={() => { isComposing.current = true; }}
            onCompositionEnd={() => { isComposing.current = false; }}
            onBlur={() => { isComposing.current = false; }}
            onPaste={(event) => {
              if (event.clipboardData.files.length === 0) return;
              event.preventDefault();
              readDropped(event.clipboardData, staging.add);
            }}
            onKeyDown={onKeyDown}
          />
        }
        actions={
          <>
            <TargetIconButton size="large" aria-label="Add files" disabled={busy} onClick={() => picker.current?.click()}><Plus /></TargetIconButton>
            {router?.model}
            {showModel && pm && <ModelChoice pm={pm} rev={personaRev} busy={stop.busy} disabled={!canWrite} onManageProviders={onManageProviders} />}
            <TargetSendButton
              mode={showsStop ? "stop" : "send"}
              busy={showsStop ? stop.stopping : busy && files.length === 0}
              disabled={showsStop ? !canWrite : !canSend || isPicking}
              onClick={showsStop ? stop.onStop : submit}
            />
          </>
        }
      />
      {isDropping && <div className="nc-drop"><EndBar id="drop">Drop to add files</EndBar></div>}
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
