import type { Message } from "../../../shared/index.ts";
import type { ReplyKey } from "../../reply-play/run.ts";
import type { DisplayRow } from "../../system-events.ts";

type TurnRow = Extract<DisplayRow, { kind: "turn" }>;

export interface LogArrangement {
  readonly rows: readonly DisplayRow[];
  /** The turn that has what runs now under it, or null when that stands after the last row. */
  readonly liveKey: string | null;
  /** The turn whose reply still plays. */
  readonly playingKey: string | null;
  /** How many cards, notices and checklists stand in the live turn. */
  readonly news: number;
}

const isOwn = (row: DisplayRow): boolean => row.kind === "message" && row.message.sender === "user";

/** The messages of a row that only says what went on beside the replies, or null for any other row. */
function newsOf(row: DisplayRow | undefined): readonly Message[] | null {
  if (row?.kind === "event_group") return row.messages;
  return row?.kind === "message" && !["user", "agent", "pm"].includes(row.message.sender) ? [row.message] : null;
}

/** Puts the news that came during a turn into it, so that what runs now stays under all of it. */
function gathered(rows: readonly DisplayRow[], at: number): readonly DisplayRow[] {
  const turn = rows[at] as TurnRow;
  const news: Message[] = [];
  let end = at + 1;
  for (let more = newsOf(rows[end]); more !== null; more = newsOf(rows[++end])) news.push(...more);
  return news.length === 0 ? rows : [...rows.slice(0, at), { ...turn, parts: [...turn.parts, ...news] }, ...rows.slice(end)];
}

/** Which rows show while a reply plays, and where the line of what runs now stands. What came after the reply waits for it, but never the reader's own messages. */
export function arrangeRows(rows: readonly DisplayRow[], live: string | null, playing: ReplyKey | null): LogArrangement {
  const at = playing === null ? -1 : rows.findLastIndex((row) => row.kind === "turn" && row.parts.some(({ id }) => id === playing));
  const shown = at < 0 ? rows : rows.slice(0, Math.max(at, rows.findLastIndex(isOwn)) + 1);
  const playingKey = at < 0 ? null : (rows[at] as TurnRow).key;
  const indexOf = (key: string | null) => (key === null ? -1 : shown.findIndex((row) => row.kind === "turn" && row.key === key));
  const liveKey = indexOf(live) < 0 ? playingKey : live;
  const liveAt = indexOf(liveKey);
  const arranged = liveAt < 0 ? shown : gathered(shown, liveAt);
  const turn = arranged[liveAt] as TurnRow | undefined;
  const news = turn ? turn.parts.filter(({ sender }) => sender === "system").length + Math.min(turn.checklists.length, 1) : 0;
  return { rows: arranged, liveKey, playingKey, news };
}

/** The parts of a turn that show while one of them plays. */
export function partsUntil(parts: readonly Message[], playing: ReplyKey | null): readonly Message[] {
  const at = playing === null ? -1 : parts.findIndex(({ id }) => id === playing);
  return at < 0 ? parts : parts.filter(({ sender }, i) => i <= at || sender === "user");
}
