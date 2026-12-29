import { useRef, useState } from "react";
import { MINUTE_TICK_MS } from "../../../limits.ts";
import { useNow } from "../../../useNow.ts";
import { Popover, PopoverTrigger, TargetPopoverContent } from "../../../ui/popover.tsx";
import type { ReactNode } from "react";
import type { ConversationId } from "../../../../shared/index.ts";
import { TargetIconButton } from "../../../ui/button.tsx";
import { MenuBranches, MenuChoice, MenuItem, MenuLine, MenuFacts, MenuPress } from "../../../ui/menu.tsx";
import { TargetPanel } from "../../../ui/panel.tsx";
import { Strip } from "../../../ui/strip.tsx";
import { MoreHorizontal } from "../../../ui/target-icons.ts";
import { useStop } from "../../../useStop.ts";
import type { StopRequestResult } from "../../../useStop.ts";
import type { ChatNotice } from "../../chat/index.tsx";
import { RenameSideChat } from "./RenameSideChat.tsx";
import type { SideChats } from "./side-chats.ts";
import { headingOf, factRowsOf } from "./subject.ts";
import type { WorkerSubject } from "./subject.ts";
import { useFinish } from "./use-finish.ts";
interface PaneProps {
  subject: WorkerSubject;
  group?: { name: string; open: () => void } | undefined;
  ready: boolean;
  retryRecords: (() => void) | null;
  sideChats: Pick<SideChats, "chats" | "blocked" | "start" | "title" | "finished">;
  computer: string;
  locked: boolean;
  onStop: (id: ConversationId) => Promise<StopRequestResult>;
  onOpenWorker: (id: ConversationId) => void;
  chat: (notice: ChatNotice | null) => ReactNode;
}

function useActions({ subject, locked, ready, onStop, sideChats }: PaneProps) {
  const { key, conversationId, session, isRunning, isEnded } = subject;
  const finish = useFinish(subject, sideChats.finished);
  const stop = useStop(session, conversationId === null ? null : () => onStop(conversationId), isRunning);
  const [attempt, setAttempt] = useState(0);
  const [dismissed, setDismissed] = useState(0);
  const canChange = ready && subject.pmId !== null && conversationId !== null && !isEnded && !locked;
  const pressStop = () => {
    setAttempt(n => n + 1);
    stop.onStop();
  };
  const notice: ChatNotice | null = finish.problem ? {
    ...finish.problem,
    ...(canChange ? { action: { label: "Try again", run: finish.run } } : {}),
  } : stop.failed && !isEnded && dismissed !== attempt ? {
    id: `stop:${key}:${attempt}`,
    text: "Couldn’t stop it",
    ...(canChange && stop.canStop && !finish.isBusy ? { action: { label: "Try again", run: pressStop } } : {}),
    onDismiss: () => setDismissed(attempt),
  } : null;
  return { canChange, pressStop, stopping: stop.stopping, finish, notice };
}

export function WorkerPane(props: PaneProps) {
  const { subject, ready, retryRecords, sideChats, computer, onOpenWorker, chat } = props;
  const { key, kind, conversationId, state } = subject;
  const [renaming, rename] = useState<string | null>(null);
  const more = useRef<HTMLButtonElement>(null);
  const [opened, setOpen] = useState<{ key: string; offset: number } | null>(null);
  const toggle = (open: boolean) => {
    const button = more.current;
    const title = button?.closest("header")?.querySelector("h2");
    if (!open || !button || !title) return setOpen(null);
    const extra = title.getBoundingClientRect().bottom - button.getBoundingClientRect().bottom;
    setOpen({ key, offset: 8 + Math.max(0, extra) });
  };
  const rows = factRowsOf(subject, useNow(MINUTE_TICK_MS));
  const facts = [...rows, ...(subject.facts.isolation ? [{ label: "Isolation", value: subject.facts.isolation.title }] : [])];
  const select = (action: () => void) => () => { setOpen(null); action(); };
  const { canChange, pressStop, stopping, finish, notice } = useActions(props);
  const strip = retryRecords && (
    <Strip id={`records:${key}`} action={{ label: "Try again", onClick: retryRecords }}>Couldn’t load Worker records</Strip>
  );

  const { chats, blocked, start } = sideChats;
  const hasTitleMenu = kind === "side-chat" || (kind === "draft" && chats.length > 0);
  return (
    <>
      <TargetPanel
        title={headingOf(subject)}
        titleMenuRef={sideChats.title}
        mode="fill"
        titleMenu={hasTitleMenu && (
          <>
            {chats.map((chat) => (
              <MenuChoice
                key={chat.conversationId}
                name={chat.title}
                checked={chat.conversationId === conversationId}
                onSelect={() => {
                  if (chat.conversationId !== conversationId) onOpenWorker(chat.conversationId);
                }}
              />
            ))}
            {kind === "side-chat" && chats.length > 0 && <MenuLine />}
            {kind === "side-chat" && <MenuItem name="New side chat" end={blocked ?? ""} disabled={blocked !== null} onSelect={() => start("title")} />}
          </>
        )}
        actions={ready && (
          <Popover key={key} open={opened?.key === key} onOpenChange={toggle}>
            <PopoverTrigger asChild><TargetIconButton ref={more} aria-label="More"><MoreHorizontal /></TargetIconButton></PopoverTrigger>
            <TargetPopoverContent size="small" align="end" sideOffset={opened?.offset} aria-label="Worker information" onOpenAutoFocus={event => { event.preventDefault(); (event.target as HTMLElement).focus(); }}
              onKeyDown={event => {
                if (event.target !== event.currentTarget || !["ArrowDown", "ArrowUp"].includes(event.key)) return;
                event.preventDefault();
                const rows = event.currentTarget.querySelectorAll<HTMLButtonElement>("button:enabled");
                rows[event.key === "ArrowDown" ? 0 : rows.length - 1]?.focus();
              }}>
              <MenuFacts rows={facts} />
              {!facts.length && <p>No details yet</p>}
              {canChange && <>
                <MenuLine />
                <MenuBranches label="Actions">
                  {kind === "side-chat" && <MenuPress name="Rename" disabled={finish.isBusy} onSelect={select(() => rename(key))} />}
                  {subject.isRunning && <MenuPress name="Stop" end={stopping ? "Stopping" : ""} disabled={stopping || finish.isBusy} onSelect={select(pressStop)} />}
                  <MenuPress name={kind === "side-chat" ? "Close without sending" : "End"} disabled={finish.isBusy} onSelect={select(finish.run)} />
                </MenuBranches>
              </>}
            </TargetPopoverContent>
          </Popover>
        )}
        subtitle={props.group}
        strip={strip}
        {...(state === null ? {} : { state })}
      >
        {chat(notice)}
      </TargetPanel>
      {renaming === key && subject.pmId !== null && kind === "side-chat" && conversationId !== null && (
        <RenameSideChat conversationId={conversationId} pmId={subject.pmId} title={subject.title} computer={computer} locked={!canChange} onClose={() => rename(null)} />
      )}
    </>
  );
}
