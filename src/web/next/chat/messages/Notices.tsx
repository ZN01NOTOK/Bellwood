import { workerEventOf } from "../../../../shared/index.ts";
import type { Message, WorkerMessageMeta } from "../../../../shared/index.ts";
import { useWorkerNow } from "../../../data-view.ts";
import { cleanWorkerTitle, workerLineParts } from "../../../format.ts";
import { MINUTE_TICK_MS } from "../../../limits.ts";
import { isWorkerCard } from "../../../system-events.ts";
import { QuietLine, Row } from "../../../ui/row.tsx";
import { Bell, CalendarClock, Clock, FolderMinus, FolderPlus, MessageSquare, RefreshCw, UserPen } from "../../../ui/target-icons.ts";
import { useMessageMark } from "../../../useMessageLog.ts";
import { useNow } from "../../../useNow.ts";
import { useChatActs } from "./chat-acts.ts";
import { systemLineOf } from "./system-line.ts";
import type { SystemLineText } from "./system-line.ts";
import { workerLineOf } from "./worker-line.ts";

const ICONS = {
  "folder-plus": FolderPlus,
  "folder-minus": FolderMinus,
  "user-pen": UserPen,
  calendar: CalendarClock,
  clock: Clock,
  refresh: RefreshCw,
  bell: Bell,
  "worker-message": MessageSquare,
} satisfies Record<NonNullable<SystemLineText["icon"]>, unknown>;

/** A Worker that reported or failed. The whole row opens it. */
export function WorkerRow({ line, at }: { line: WorkerMessageMeta; at: number }) {
  const { device, onOpenWorker } = useChatActs();
  const now = useWorkerNow(device, line.workerConversationId);
  const clock = useNow(MINUTE_TICK_MS, now.state === "working" ? Infinity : null);
  const { state, end } = workerLineOf(line, at, now, clock);
  return <Row name={cleanWorkerTitle(line.title)} {...(state ? { state } : {})} end={end} {...(onOpenWorker ? { onClick: () => onOpenWorker(line.workerConversationId) } : {})} />;
}

/** Something that went on beside the replies: a Worker, a trigger, the project itself. */
export function Notice({ message }: { message: Message }) {
  const mark = useMessageMark(message.id);
  const { onOpenWorker } = useChatActs();
  const line = workerEventOf(message);
  if (line && isWorkerCard(message) && line.event !== "side_chat_returned") return <div ref={mark}><WorkerRow line={line} at={message.createdAt} /></div>;
  if (line) {
    const { title, state, detail } = workerLineParts(line);
    const text = [cleanWorkerTitle(title), state, detail].filter(Boolean).join(" ");
    return (
      <div ref={mark}>
        <QuietLine icon={MessageSquare} {...(onOpenWorker ? { onOpen: () => onOpenWorker(line.workerConversationId) } : {})}>{text}</QuietLine>
      </div>
    );
  }
  const { icon, text, title } = systemLineOf(message);
  return <div ref={mark} title={title ?? undefined}><QuietLine {...(icon === null ? {} : { icon: ICONS[icon] })}>{text}</QuietLine></div>;
}
