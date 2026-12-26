import { useLayoutEffect, useRef, useState } from "react";
import type { ReactNode, RefObject } from "react";
import type { ConversationId } from "../../../../shared/index.ts";
import { TargetIconButton } from "../../../ui/button.tsx";
import { Menu, MenuChoice, MenuItem, MenuLine } from "../../../ui/menu.tsx";
import { TargetPanel } from "../../../ui/panel.tsx";
import { Strip } from "../../../ui/strip.tsx";
import { MoreHorizontal } from "../../../ui/target-icons.ts";
import { useStop } from "../../../useStop.ts";
import type { StopRequestResult } from "../../../useStop.ts";
import type { ChatNotice } from "../../chat/index.tsx";
import { RenameSideChat } from "./RenameSideChat.tsx";
import type { SideChats } from "./side-chats.ts";
import { headingOf } from "./subject.ts";
import type { WorkerSubject } from "./subject.ts";
import { useFinish } from "./use-finish.ts";
import { WorkerDetails } from "./WorkerDetails.tsx";
import type { DetailsPage } from "./WorkerDetails.tsx";

function useOver(key: string) {
  const [at, setAt] = useState(key);
  const [page, setPage] = useState<DetailsPage | null>(null);
  const [isRenaming, setRenaming] = useState(false);
  if (at !== key) {
    setAt(key);
    setPage(null);
    setRenaming(false);
  }
  return { page, setPage, isRenaming, setRenaming };
}

function usePageFocus(page: DetailsPage | null, body: RefObject<HTMLDivElement | null>, more: RefObject<HTMLButtonElement | null>) {
  const shown = useRef(page);
  useLayoutEffect(() => {
    const from = shown.current;
    shown.current = page;
    if (from === page || document.activeElement !== document.body) return;
    const next = page === null ? more.current : (from === "isolation" ? body.current : body.current?.closest("section"))?.querySelector("button");
    next?.focus({ preventScroll: true });
  }, [page, body, more]);
}

interface PaneProps {
  subject: WorkerSubject;
  ready: boolean;
  retryRecords: (() => void) | null;
  sideChats: Pick<SideChats, "chats" | "blocked" | "start" | "title" | "isCurrent">;
  computer: string;
  locked: boolean;
  onStop: (id: ConversationId) => Promise<StopRequestResult>;
  onOpenWorker: (id: ConversationId) => void;
  onBack: (() => void) | undefined;
  onClose: () => void;
  chat: (notice: ChatNotice | null) => ReactNode;
}

function useActions({ subject, locked, ready, onStop, onBack, onClose, sideChats }: PaneProps) {
  const { key, conversationId, session, isRunning, isEnded } = subject;
  const finish = useFinish(subject, sideChats.isCurrent, onBack ?? onClose);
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
  const { subject, ready, retryRecords, sideChats, computer, onOpenWorker, onBack, onClose, chat } = props;
  const { key, kind, conversationId, state } = subject;
  const { page, setPage, isRenaming, setRenaming } = useOver(key);
  const { canChange, pressStop, stopping, finish, notice } = useActions(props);
  const body = useRef<HTMLDivElement>(null);
  const more = useRef<HTMLButtonElement>(null);
  usePageFocus(page, body, more);
  const strip = retryRecords && (
    <Strip id={`records:${key}`} action={{ label: "Try again", onClick: retryRecords }}>Couldn’t load Worker records</Strip>
  );
  if (page !== null) return <WorkerDetails subject={subject} page={page} strip={strip} bodyRef={body} onPage={setPage} onClose={onClose} />;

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
        onBack={onBack}
        backKey={kind}
        onClose={onClose}
        actions={ready && (
          <Menu key={key} align="end" trigger={<TargetIconButton ref={more} aria-label="More"><MoreHorizontal /></TargetIconButton>}>
            {kind === "side-chat" && canChange && <MenuItem name="Rename" disabled={finish.isBusy} onSelect={() => setRenaming(true)} />}
            <MenuItem name="Details" onSelect={() => setPage("details")} />
            {subject.isRunning && canChange && <MenuItem name="Stop" end={stopping ? "Stopping" : ""} disabled={stopping || finish.isBusy} onSelect={pressStop} />}
            {canChange && <MenuItem name={kind === "side-chat" ? "Close without sending" : "End"} disabled={finish.isBusy} onSelect={finish.run} />}
          </Menu>
        )}
        strip={strip}
        {...(state === null ? {} : { state })}
      >
        {chat(notice)}
      </TargetPanel>
      {isRenaming && subject.pmId !== null && kind === "side-chat" && conversationId !== null && (
        <RenameSideChat conversationId={conversationId} pmId={subject.pmId} title={subject.title} computer={computer} locked={!canChange} onClose={() => setRenaming(false)} />
      )}
    </>
  );
}
